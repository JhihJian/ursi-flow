import { agyPaneConfig } from '../../pane-configs/agy/index.ts'
import { piPaneConfig } from '../../pane-configs/pi/index.ts'
import { shellPaneConfig } from '../../pane-configs/shell.ts'
import type { PaneConfig, PaneOptionDef } from '../../pane-configs/types.ts'
import { PaneError } from './config.ts'

export interface PaneConfigSummary {
  id: string
  label: string
  prefix: string
  options: PaneOptionDef[]
}

export class PaneConfigRegistry {
  private readonly byId = new Map<string, PaneConfig>()
  private readonly byPrefix = new Map<string, PaneConfig>()

  constructor(configs: PaneConfig[]) {
    for (const cfg of configs) {
      this.register(cfg)
    }
  }

  register(config: PaneConfig): void {
    const id = config.id.trim()
    const prefix = config.prefix.trim()
    if (!id || !prefix) {
      throw new PaneError('Pane Config 缺少 id 或 prefix', 500, 'invalid_pane_config')
    }
    if (this.byId.has(id)) {
      throw new PaneError(`Pane Config id 重复：${id}`, 500, 'duplicate_pane_config_id')
    }
    if (this.byPrefix.has(prefix)) {
      throw new PaneError(`Pane Config prefix 冲突：${prefix}`, 500, 'duplicate_pane_config_prefix')
    }
    this.byId.set(id, config)
    this.byPrefix.set(prefix, config)
  }

  get(id: string): PaneConfig | null {
    return this.byId.get(id) ?? null
  }

  getByPrefix(prefix: string): PaneConfig | null {
    return this.byPrefix.get(prefix) ?? null
  }

  list(): PaneConfig[] {
    return [...this.byId.values()]
  }

  listSummaries(): PaneConfigSummary[] {
    return this.list().map((c) => ({
      id: c.id,
      label: c.label,
      prefix: c.prefix,
      options: c.options ?? [],
    }))
  }
}

export const defaultPaneConfigRegistry = new PaneConfigRegistry([
  shellPaneConfig,
  agyPaneConfig,
  piPaneConfig,
])
