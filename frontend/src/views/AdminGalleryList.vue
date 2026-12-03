<template>
  <div>
    <AppHeader>
      <template #title>
        <span class="text-ink-2">管理 · {{ activeTab === "trash" ? "回收站" : "图库" }}</span>
      </template>
    </AppHeader>
    <main id="main-content" class="p-4 space-y-6">
      <!-- 图库 / 回收站 标签切换；状态同步到 ?tab= 支持深链与前进后退 -->
      <div role="tablist" aria-label="图库管理"
           class="inline-flex items-center gap-1 rounded-lg bg-surface-2 p-0.5 text-sm">
        <button v-for="t in TABS" :key="t.key"
                type="button"
                role="tab"
                :aria-selected="activeTab === t.key"
                class="rounded-md px-3 py-1 transition-colors"
                :class="activeTab === t.key
                  ? 'bg-surface-3 font-medium text-ink shadow-sm'
                  : 'text-ink-2 hover:text-ink'"
                @click="switchTab(t.key)">
          {{ t.label }}
        </button>
      </div>

      <!-- v-if 按需挂载：切到哪个标签才请求哪个面板的数据，切回时重新拉取 -->
      <GalleryListPane v-if="activeTab === 'gallery'" />
      <TrashPane v-else-if="activeTab === 'trash'" />
    </main>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import AppHeader from "../components/AppHeader.vue"
import GalleryListPane from "../components/admin/GalleryListPane.vue"
import TrashPane from "../components/admin/TrashPane.vue"

type TabKey = "gallery" | "trash"

const TABS: ReadonlyArray<{ key: TabKey; label: string }> = [
  { key: "gallery", label: "图库" },
  { key: "trash", label: "回收站" },
]

const route = useRoute()
const router = useRouter()

function tabFromQuery(): TabKey {
  return route.query.tab === "trash" ? "trash" : "gallery"
}

const activeTab = ref<TabKey>(tabFromQuery())

// 浏览器前进/后退或外部改 URL 时同步标签状态
watch(() => route.query.tab, () => {
  activeTab.value = tabFromQuery()
})

function switchTab(key: TabKey) {
  activeTab.value = key
  // 图库是默认态：切回时清掉 tab 参数，保持 URL 干净
  const query = { ...route.query }
  if (key === "trash") {
    query.tab = "trash"
  } else {
    delete query.tab
  }
  void router.replace({ path: route.path, query })
}
</script>
