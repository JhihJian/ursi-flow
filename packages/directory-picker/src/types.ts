import type { DirListing } from '@ursi/location/listing'

/**
 * 契约类型：数据由调用方注入，包本身不发请求。
 *
 * 目录清单的形态与输入切分规则都来自 `@ursi/location/listing`，这里只做转发，
 * 不另立一套同名说法。`ListDirFn` 的 `target` 是位置 URI（`file:///abs`、
 * `ssh://<设备名>/abs`）或本机简写（`~`、`/abs`），服务端负责解析、realpath
 * 规范化、目录校验与排序。
 */

export type { DirEntry, DirListing } from '@ursi/location/listing'

/** 数据注入：给定导航目标，返回该目录的子目录清单。 */
export type ListDirFn = (target: string) => Promise<DirListing>

/**
 * 数据注入：在 target 下新建子目录 name（单段名称，不含路径分隔符），成功即视为已存在。
 * 由调用方注入（fs-web 的 createDir 命令）：包不发请求，未注入就没有新建入口。
 */
export type CreateDirFn = (target: string, name: string) => Promise<void>

/** 可切换的设备。`device` 是 ssh 设备名，本机不需要这一项（组件固定把它放在第一项）。 */
export interface DeviceOption {
  device: string
  /** 展示名；缺省显示设备名。 */
  label?: string
}
