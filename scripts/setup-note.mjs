import { preparePython } from './python-runtime.mjs'

preparePython({
  name: 'Note',
  directory: '.venv-note',
  requirements: 'backend/src/note/requirements.txt',
  modules: ['fastapi', 'uvicorn', 'multipart', 'markdown', 'yaml', 'aiofiles', 'cryptography',
    'bcrypt', 'itsdangerous', 'slowapi', 'colorama', 'pydantic'],
  marker: 'yy-note-installed',
  assets: {
    script: 'backend/src/note/scripts/vendor_assets.py',
    lock: 'backend/src/note/scripts/vendor_lock.json',
  },
})
