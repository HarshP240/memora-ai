import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'

import { AppRoutes, makeQueryClient, Providers } from '@/App'

import './index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Providers client={makeQueryClient()}>
      <BrowserRouter><AppRoutes /></BrowserRouter>
    </Providers>
  </StrictMode>,
)
