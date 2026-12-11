"""Install a pinned, checksum-verified scanner in a caller-selected tools directory."""
import hashlib
import io
from pathlib import Path
import platform
import sys
import tarfile
import urllib.request

VERSION='8.30.1'
SHA256='551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'


def main():
    if platform.system()!='Linux' or platform.machine() not in ('x86_64','AMD64'):
        raise SystemExit('This installer supports Linux x86_64; install Gitleaks manually elsewhere')
    destination=Path(sys.argv[1]).resolve()
    destination.mkdir(parents=True,exist_ok=True)
    target=destination/'gitleaks'
    if target.exists():raise SystemExit('Refusing to overwrite an existing scanner')
    url=f'https://github.com/gitleaks/gitleaks/releases/download/v{VERSION}/gitleaks_{VERSION}_linux_x64.tar.gz'
    data=urllib.request.urlopen(url,timeout=60).read()
    if hashlib.sha256(data).hexdigest()!=SHA256:raise SystemExit('Scanner checksum mismatch')
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        binary=archive.extractfile('gitleaks').read()
    with target.open('xb') as handle:handle.write(binary)
    target.chmod(0o700)
    print('Installed checksum-verified Gitleaks '+VERSION)


if __name__=='__main__':main()
