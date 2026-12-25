import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import '@fontsource/barlow-condensed/latin-700.css'
import '@fontsource-variable/source-sans-3'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './style.css'
import './studio.css'

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
