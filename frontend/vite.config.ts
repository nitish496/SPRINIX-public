import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const sampleModule = 'virtual:sprinix-sample'
const sampleCsv = fileURLToPath(new URL('../data/students.csv', import.meta.url))

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'sprinix-sample-data',
      resolveId(id) { if (id === sampleModule) return '\0' + id },
      load(id) {
        if (id !== '\0' + sampleModule) return
        this.addWatchFile(sampleCsv)
        return `export default ${JSON.stringify(readFileSync(sampleCsv, 'utf8'))}`
      },
    },
  ],
  server: { proxy: { '/api': 'http://127.0.0.1:8000' } },
})
