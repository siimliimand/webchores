import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './sidepanel.css'

const container = document.getElementById('root')
if (!container) throw new Error('sidepanel: missing #root element')

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
