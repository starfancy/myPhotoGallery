import { defineStore } from "pinia"
import { ref } from "vue"
import { apiGet } from "../api"
import type { ImageRow } from "./browse"

export interface TimelineDayNode { day: number; count: number }
export interface TimelineMonthNode {
  month: number; count: number; days: TimelineDayNode[]
}
export interface TimelineYearNode {
  year: number; count: number; months: TimelineMonthNode[]
}
export interface TimelineTree {
  years: TimelineYearNode[]
  unknown_count: number
}

export interface TimelineImage extends ImageRow {
  gallery_id: number
  root_id: number
  gallery_name: string
  folder_path: string
}

export interface DayPage {
  items: TimelineImage[]
  total: number
  page: number
  page_size: number
}

/** "unknown" | "date:YYYY-MM-DD" | "month:YYYY-MM" */
export type TimelineKey = string

export const PAGE_SIZE = 200
const CACHE_MAX = 20

interface CacheEntry {
  pages: Map<number, TimelineImage[]>
  total: number
  atime: number
}

export const useTimelineStore = defineStore("timeline", () => {
  const tree = ref<TimelineTree | null>(null)
  const cache = ref(new Map<TimelineKey, CacheEntry>())

  async function fetchTree(signal?: AbortSignal): Promise<TimelineTree> {
    const t = await apiGet<TimelineTree>("/api/timeline/tree", signal)
    tree.value = t
    return t
  }

  function evict() {
    while (cache.value.size > CACHE_MAX) {
      let oldestKey: TimelineKey | null = null
      let oldest = Infinity
      for (const [k, v] of cache.value) {
        if (v.atime < oldest) {
          oldest = v.atime
          oldestKey = k
        }
      }
      if (oldestKey) cache.value.delete(oldestKey)
      else break
    }
  }

  async function loadImages(key: TimelineKey, page: number): Promise<DayPage> {
    let entry = cache.value.get(key)
    if (!entry) {
      entry = { pages: new Map(), total: 0, atime: Date.now() }
      cache.value.set(key, entry)
      evict()
    }
    const hit = entry.pages.get(page)
    if (hit) {
      entry.atime = Date.now()
      return { items: hit, total: entry.total, page, page_size: PAGE_SIZE }
    }
    const params = new URLSearchParams({ page: String(page) })
    if (key === "unknown") params.set("unknown", "1")
    else if (key.startsWith("month:")) params.set("month", key.slice("month:".length))
    else params.set("date", key.slice("date:".length))
    const r = await apiGet<DayPage>(`/api/timeline/images?${params}`)
    entry.pages.set(page, r.items)
    entry.total = r.total
    entry.atime = Date.now()
    return r
  }

  function invalidate(key: TimelineKey) {
    cache.value.delete(key)
  }

  function clearAll() {
    cache.value.clear()
  }

  return { tree, cache, fetchTree, loadImages, invalidate, clearAll }
})
