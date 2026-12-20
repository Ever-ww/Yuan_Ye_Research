import './service-card.css'

// Shared by the native Orca manager and isolated plugin services.
export const serviceButtons = `
  <button type="button" name="start" disabled>
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.3v11.4L13 8Z"/></svg>启动
  </button>
  <button type="button" name="stop" disabled>
    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1.2"/></svg>停止
  </button>
  <button type="button" name="restart" disabled>
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 7a5.5 5.5 0 1 0-1 4.4M13.5 2.6V7H9.2"/></svg>重启
  </button>`
