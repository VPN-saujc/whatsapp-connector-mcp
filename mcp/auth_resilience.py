"""Keep temporary identity-provider outages distinct from invalid credentials.

No cached identities or relaxed validation: Google and the owner check still
authorize every request. Context is request-local and contains no credentials.
"""
import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import json
import logging
import time

import httpx2 as httpx
from fastmcp.server.auth.providers.google import GoogleProvider

log = logging.getLogger(__name__)


@dataclass
class AuthAttempt:
    transient: bool = False


attempt = ContextVar('oauth_attempt', default=None)


def transient_failure():
    current = attempt.get()
    if current is not None:
        current.transient = True


def temporary_status(status):
    return status == 429 or 500 <= status <= 599


class ValidationTransport(httpx.AsyncBaseTransport):
    """Retry only read-only Google verification, once, with bounded timeouts."""
    def __init__(self, inner=None, retry_delay=0.2):
        self.inner = inner if inner is not None else httpx.AsyncHTTPTransport(
            limits=httpx.Limits(max_connections=8, max_keepalive_connections=4,
                               keepalive_expiry=30))
        self.retry_delay = retry_delay

    async def handle_async_request(self, request):
        retryable = request.method == 'GET' and request.url.host in {
            'oauth2.googleapis.com', 'www.googleapis.com'}
        for number in range(2 if retryable else 1):
            try:
                response = await self.inner.handle_async_request(request)
            except httpx.RequestError:
                if retryable and number == 0:
                    await asyncio.sleep(self.retry_delay)
                    continue
                transient_failure()
                raise
            if not temporary_status(response.status_code):
                return response
            if retryable and number == 0:
                await response.aclose()
                await asyncio.sleep(self.retry_delay)
                continue
            transient_failure()
            return response

    async def aclose(self):
        await self.inner.aclose()


def validation_client():
    return httpx.AsyncClient(transport=ValidationTransport(),
        timeout=httpx.Timeout(6, connect=4))


class ResilientGoogleProvider(GoogleProvider):
    @asynccontextmanager
    async def _upstream_oauth_client(self):
        # Preserve the library's OAuth exchange and refresh semantics. Never
        # retry POSTs: a lost reply may already have rotated a refresh token.
        async with super()._upstream_oauth_client() as client:
            async def record_status(response):
                if temporary_status(response.status_code):
                    transient_failure()
            # FastMCP 4's minimal OAuth client owns an httpx2 client.
            http_client = getattr(client, '_client', client)
            http_client.event_hooks['response'].append(record_status)
            try:
                yield client
            except Exception as error:
                if isinstance(error, httpx.RequestError) or getattr(
                        error, 'error', None) in {'server_error', 'temporarily_unavailable'}:
                    transient_failure()
                raise


class AuthAvailabilityMiddleware:
    """Library failures become 503 only when a transient upstream failure is known.

    FastMCP catches verification exceptions and returns None/invalid_grant. This
    outer ASGI boundary retains the reason without changing its security checks.
    It also covers bearer authentication middleware, outside route exceptions.
    """
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        state = AuthAttempt()
        context = attempt.set(state)
        started = time.monotonic()
        replaced = False
        response_started = False
        path = scope.get('path', '')
        stage = 'mcp' if path == '/whatsapp' else 'token' if path == '/token' else 'oauth'
        async def safe_send(message):
            nonlocal replaced, response_started
            if message['type'] == 'http.response.start':
                response_started = True
                status = message['status']
                if state.transient and status in (400, 401, 403):
                    replaced = True
                    body = b'{"error":"temporarily_unavailable","error_description":"Identity verification is temporarily unavailable. Retry later."}'
                    await send({'type': 'http.response.start', 'status': 503, 'headers': [
                        (b'content-type', b'application/json'), (b'cache-control', b'no-store'),
                        (b'retry-after', b'5'), (b'content-length', str(len(body)).encode())]})
                    await send({'type': 'http.response.body', 'body': body})
                    status = 503
                if status >= 400 and (path in {'/whatsapp', '/token', '/auth/callback'}):
                    log.warning(json.dumps({'event': 'oauth_request_failed', 'stage': stage,
                        'status': status, 'temporary_upstream_failure': state.transient,
                        'elapsed_ms': round((time.monotonic()-started)*1000)}))
            if not replaced:
                await send(message)
        try:
            await self.app(scope, receive, safe_send)
        except Exception as error:
            # FastMCP 4.1+ propagates transient token-endpoint errors instead of
            # converting them into invalid_grant. Handle only confirmed upstream
            # transport/provider failures, before response headers are sent.
            temporary_error = isinstance(error, (httpx.RequestError, httpx.HTTPStatusError)) or getattr(
                error, 'error', None) in {'server_error', 'temporarily_unavailable'}
            if not (state.transient and temporary_error and not response_started):
                raise
            await safe_send({'type': 'http.response.start', 'status': 401, 'headers': []})
            await safe_send({'type': 'http.response.body', 'body': b''})
        finally:
            attempt.reset(context)
