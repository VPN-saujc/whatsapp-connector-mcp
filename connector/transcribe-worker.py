"""Private CPU transcription worker. Audio enters stdin; JSON leaves stdout.

Run on the media worker under a dedicated forced SSH command. No network inference, GPU,
chat instructions, message logs or permanent audio copies.
"""
import fcntl
import io
import json
import os
from pathlib import Path
import signal
import sys
import base64

os.umask(0o077)
os.environ['OMP_NUM_THREADS'] = '2'
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['HF_HUB_OFFLINE'] = '1'
ROOT = Path(os.environ.get('WA_WORKER_DIR', Path.home() / '.local/share/whatsapp-media-worker'))
MAX_BYTES = 20 * 1024 * 1024
MAX_SECONDS = 15 * 60


def make_preview(content):
    from PIL import Image, ImageOps
    import warnings
    Image.MAX_IMAGE_PIXELS = 25_000_000
    warnings.simplefilter('error', Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(content)) as image:
        if image.format not in ('JPEG', 'PNG', 'WEBP', 'GIF'):
            raise ValueError('unsupported_image')
        animated = bool(getattr(image, 'is_animated', False))
        image.seek(0)
        image = ImageOps.exif_transpose(image).convert('RGB')
        image.thumbnail((1600, 1600))
        for size, quality in [(1600, 80), (1400, 65), (1100, 55), (800, 45)]:
            image.thumbnail((size, size))
            output = io.BytesIO()
            image.save(output, format='WEBP', quality=quality, method=4)
            data = output.getvalue()
            if len(data) <= 150 * 1024:
                print(json.dumps({'mime': 'image/webp', 'data': base64.b64encode(data).decode('ascii'),
                                  'width': image.width, 'height': image.height, 'first_frame_only': animated}))
                return
        raise ValueError('preview_too_large')


def main():
    signal.alarm(14 * 60)
    os.nice(10)
    with (ROOT / 'worker.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        options = json.loads(sys.stdin.buffer.readline(1024))
        language = options.get('language', 'es')
        if language not in ('es', 'en', 'auto'):
            raise ValueError('invalid_language')
        content = sys.stdin.buffer.read(MAX_BYTES + 1)
        if not content or len(content) > MAX_BYTES:
            raise ValueError('size_limit')
        if options.get('operation') == 'preview':
            signal.alarm(60)
            make_preview(content)
            return
        import av
        import numpy as np
        from faster_whisper import WhisperModel

        # Bound decoded duration and memory even if container metadata is false.
        samples = []
        count = 0
        with av.open(io.BytesIO(content)) as container:
            if not container.streams.audio:
                raise ValueError('not_audio')
            resampler = av.AudioResampler(format='s16', layout='mono', rate=16000)
            for frame in container.decode(audio=0):
                for converted in resampler.resample(frame):
                    array = converted.to_ndarray().reshape(-1)
                    count += array.size
                    if count > MAX_SECONDS * 16000:
                        raise ValueError('duration_limit')
                    samples.append(array)
            for converted in resampler.resample(None):
                array = converted.to_ndarray().reshape(-1)
                count += array.size
                if count > MAX_SECONDS * 16000:
                    raise ValueError('duration_limit')
                samples.append(array)
        if not samples:
            raise ValueError('empty_audio')
        audio = np.concatenate(samples).astype(np.float32) / 32768.0
        del samples, content
        model = WhisperModel(str(ROOT / 'model-small'), device='cpu', compute_type='int8', cpu_threads=2,
                             num_workers=1, local_files_only=True)
        segments, info = model.transcribe(audio, language=None if language == 'auto' else language,
                                          beam_size=3, vad_filter=True,
                                          condition_on_previous_text=False)
        items = [{'start': round(s.start, 2), 'end': round(s.end, 2), 'text': s.text.strip(),
                  'avg_logprob': round(s.avg_logprob, 3), 'no_speech_prob': round(s.no_speech_prob, 3)}
                 for s in segments]
        result = {'text': ' '.join(s['text'] for s in items), 'segments': items,
                  'language': info.language, 'language_probability': round(info.language_probability, 3),
                  'duration': round(count / 16000, 2), 'model': 'faster-whisper-small-int8',
                  'automatic': True, 'requested_language': language}
        print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Inputs and decoder errors can contain private details. Return a fixed error.
        print('{"error":"transcription_failed"}')
        sys.exit(1)
