import type { HomeFlags } from '../lib/pure/homeCatalog'

export interface Project extends HomeFlags {
  id: string
  name: string
  path: string
  hostname: string
  description: string
  last_modified: string
  keyword: string
  frontend_port?: number
  backend_port?: number
  archived: boolean
}
