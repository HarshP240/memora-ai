import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router-dom'

import { AppRoutes, makeQueryClient, Providers } from '@/App'
import { BROWSER_MODE } from '@/services/api'

import './index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Providers client={makeQueryClient()}>
      {/* The static build uses hash URLs (/#/playground) so it works on any static host and sub-path without server rewrites. */}
      {BROWSER_MODE ? <HashRouter><AppRoutes /></HashRouter> : <BrowserRouter><AppRoutes /></BrowserRouter>}
    </Providers>
  </StrictMode>,
)
