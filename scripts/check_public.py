"""Fail-closed publication allowlist and privacy checks; never prints matched values.

Supplement with Gitleaks and human review. A pattern scan cannot prove privacy.
"""
import argparse
import io
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = 'publication-files.txt'
FORBIDDEN_PARTS = {'node_modules','.venv','venv','__pycache__','.git','auth','session',
                   'sessions','oauth','state','data','media','uploads','backups','reports',
                   '.wwebjs_auth','.wwebjs_cache','web-cache'}
FORBIDDEN_NAMES = {'config.json','secrets.json','access-key','media-worker-key','media-known-hosts'}
ALLOWED_SUFFIXES = {'.py','.js','.json','.html','.css','.md','.txt','.lock','.yml','.yaml','.example'}
SPECIAL = {'Dockerfile','.dockerignore','.gitignore','.gitattributes','.env.example','.githooks/pre-commit','.github/CODEOWNERS'}
RULES = {
    'private key': re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----'),
    'GitHub token': re.compile(r'\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b'),
    'Google API key': re.compile(r'\bAIza[0-9A-Za-z_-]{35}\b'),
    'AWS access key': re.compile(r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b'),
    'private network address': re.compile(r'\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b'),
    'embedded URL credentials': re.compile(r'https?://[^\s/\'"<>:]+:[^\s/\'"<>@]+@'),
}
EMAIL = re.compile(r'(?<![\w.-])[\w.+-]+@([\w.-]+\.[a-zA-Z]{2,})(?![\w.-])')


def git(*args):
    return subprocess.check_output(['git','-C',str(ROOT),*args])


def index_snapshot():
    entries=[]
    for record in git('ls-files','-s','-z').split(b'\0'):
        if not record:continue
        metadata,name=record.split(b'\t',1)
        mode,oid,stage=metadata.split()
        if stage!=b'0':raise SystemExit('Resolve index conflicts before scanning')
        entries.append((name.decode('utf-8'),mode,oid))
    # Batch object reads: exact indexed bytes, without one process per file.
    data=subprocess.check_output(['git','-C',str(ROOT),'cat-file','--batch'],
                                 input=b''.join(oid+b'\n' for _,_,oid in entries))
    stream=io.BytesIO(data);result={}
    for name,mode,expected in entries:
        oid,kind,size=stream.readline().split()
        if oid!=expected or kind!=b'blob':raise SystemExit('Unexpected Git object')
        raw=stream.read(int(size))
        if stream.read(1)!=b'\n':raise SystemExit('Truncated Git object')
        result[name]=(mode,raw)
    return result


def inspect(name, raw):
    errors=[]
    path=PurePosixPath(name)
    if (path.is_absolute() or '..' in path.parts or set(path.parts)&FORBIDDEN_PARTS
            or path.name in FORBIDDEN_NAMES or (path.name.startswith('.env') and name!='.env.example')
            or (name not in SPECIAL and path.suffix not in ALLOWED_SUFFIXES)):
        return ['forbidden path/type']
    if len(raw)>2*1024*1024 or b'\0' in raw:
        return ['binary or oversized file']
    try:text=raw.decode('utf-8')
    except UnicodeDecodeError:return ['non-UTF-8 file']
    for label,pattern in RULES.items():
        if pattern.search(text):errors.append(label)
    # Identifiers and synthetic reserved-domain addresses are not personal email.
    allowed={'c.us','g.us','example.com','example.org','example.net'}
    for match in EMAIL.finditer(text):
        domain=match.group(1).lower()
        if domain not in allowed and not domain.endswith(('.invalid','.test','.example')):
            errors.append('non-example email address');break
    return errors


def main():
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group()
    mode.add_argument('--staged',action='store_true',help='Scan exact index bytes, including the allowlist')
    mode.add_argument('--tracked',action='store_true',help='Scan tracked working tree files, for CI')
    args=parser.parse_args()
    indexed=index_snapshot() if args.staged else {}
    read=lambda name:indexed[name][1] if args.staged else (ROOT/name).read_bytes()
    approved=set(read(MANIFEST).decode('utf-8').splitlines())
    if args.staged:
        names=list(indexed)
    elif args.tracked:
        names=git('ls-files','-z').decode('utf-8').strip('\0').split('\0')
    else:
        names=[]
        for directory,dirs,files in __import__('os').walk(ROOT):
            dirs[:]=[d for d in dirs if d not in FORBIDDEN_PARTS]
            names.extend((Path(directory)/name).relative_to(ROOT).as_posix() for name in files)
    failures=[]
    for name in sorted(set(names)|approved):
        if name not in approved:
            failures.append((name,['not in publication allowlist']));continue
        try:
            if args.staged:
                mode=indexed[name][0]
                if mode not in (b'100644',b'100755'):raise ValueError('symlink or missing index entry')
            elif (ROOT/name).is_symlink():raise ValueError('symlink')
            errors=inspect(name,read(name))
        except (OSError,ValueError,KeyError,subprocess.CalledProcessError):errors=['missing or unsafe file']
        if errors:failures.append((name,errors))
    for name,errors in failures:print(name+': '+', '.join(errors))
    if failures:raise SystemExit(1)
    print(f'Publication checks passed: {len(names)} files; no matched secret/private-address patterns.')


if __name__=='__main__':main()
