"""Run only synthetic tests with fresh HOME/state and fake WhatsApp transports."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    node = shutil.which('node')
    if not node:
        raise SystemExit('Node.js 22.12+ is required')
    if not shutil.which('ffmpeg'):
        raise SystemExit('ffmpeg with libopus is required for the synthetic voice-note tests')
    with tempfile.TemporaryDirectory(prefix='wa-synthetic-') as directory:
        env = {k:v for k,v in os.environ.items() if not k.startswith(('WA_', 'SOS_', 'GOOGLE_', 'FAST_MCP_', 'FASTMCP_', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH'))}
        env.update(HOME=directory, USERPROFILE=directory, XDG_CONFIG_HOME=directory+'/config',
                   XDG_STATE_HOME=directory+'/state', XDG_DATA_HOME=directory+'/data',
                   WA_DOCUMENT_PYTHON=sys.executable, PYTHONDONTWRITEBYTECODE='1',
                   SOS_TEST_NODE=node, SOS_TEST_CONNECTOR=str(ROOT/'connector'),
                   NO_PROXY='127.0.0.1,localhost', no_proxy='127.0.0.1,localhost')
        commands = [
            ([sys.executable,'-B','-m','unittest','discover','-s','scripts','-p','test_*.py','-v'],ROOT),
            ([node,'--test','--test-concurrency=1',*[str(p) for p in sorted((ROOT/'connector/test').glob('*.test.js'))]],ROOT/'connector'),
            ([sys.executable,'-B','-m','unittest','discover','-s','test','-p','test*.py','-v'],ROOT/'connector'),
            ([sys.executable,'-B','-m','unittest','discover','-p','test*.py','-v'],ROOT/'mcp'),
        ]
        for argv,cwd in commands:
            print('Synthetic suite:',cwd.name,flush=True)
            subprocess.run(argv,cwd=cwd,env=env,check=True)


if __name__ == '__main__':
    main()
