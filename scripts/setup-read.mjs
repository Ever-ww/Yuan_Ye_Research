import { preparePython } from './python-runtime.mjs'

preparePython({
  name: 'Read、Write 和 Skills',
  directory: '.venv',
  requirements: 'backend/requirements.txt',
  modules: ['fastapi', 'uvicorn', 'multipart', 'pypdf', 'httpx', 'tzdata'],
  marker: 'yy-read-installed',
})
