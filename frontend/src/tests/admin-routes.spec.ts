import { beforeEach, describe, expect, it, vi } from "vitest"
import { mount } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import {
  createMemoryHistory,
  createRouter,
  type RouteRecordRaw,
  type Router,
} from "vue-router"
import { useAuthStore, type AuthUser } from "../stores/auth"
import { authGuard, routes } from "../router"
import AppHeader from "../components/AppHeader.vue"

// A minimal set of routes that mirrors router.ts's meta flags. We can't
// import the production `router` because it uses createWebHistory() (browser
// history) and would try to fetchMe() on the first navigation.
const testRoutes: RouteRecordRaw[] = [
  { path: "/", redirect: "/galleries" },
  { path: "/login", component: { template: "<div>login</div>" }, meta: { public: true } },
  { path: "/galleries", component: { template: "<div>galleries</div>" } },
  {
    path: "/admin",
    component: { template: "<div>admin</div>" },
    meta: { requiresAdmin: true },
  },
  {
    path: "/admin/galleries",
    component: { template: "<div>admin galleries</div>" },
    meta: { requiresAdmin: true },
  },
  {
    path: "/admin/galleries/:gid",
    component: { template: "<div>admin gallery</div>" },
    meta: { requiresAdmin: true },
  },
  {
    path: "/admin/users",
    component: { template: "<div>admin users</div>" },
    meta: { requiresAdmin: true },
  },
]

function makeRouter(): Router {
  const r = createRouter({ history: createMemoryHistory(), routes: testRoutes })
  // Wire the SAME authGuard the production router uses. Tests seed the store
  // directly so fetchMe() is not triggered.
  r.beforeEach((to) => authGuard(to, useAuthStore()))
  return r
}

function seedUser(role: "admin" | "viewer" | null) {
  const auth = useAuthStore()
  if (role === null) {
    auth.user = null
  } else {
    auth.user = {
      id: 1,
      username: "u",
      role,
      access_scope: "lan_only",
    } as AuthUser
  }
}

describe("authGuard", () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // Stub fetch so the guard's fetchMe() call doesn't attempt real network
    // I/O. We return 401 to simulate "not logged in"; tests that seed a user
    // trip the null-check first and never reach the fetch.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: "unauthenticated", message: "no session" } }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
    )
  })

  it("redirects unauthenticated user to /login", async () => {
    const r = makeRouter()
    seedUser(null)
    await r.push("/admin")
    expect(r.currentRoute.value.path).toBe("/login")
    expect(r.currentRoute.value.query.next).toBe("/admin")
  })

  it("redirects viewer away from /admin to /galleries", async () => {
    const r = makeRouter()
    seedUser("viewer")
    await r.push("/admin")
    expect(r.currentRoute.value.path).toBe("/galleries")
  })

  it("redirects viewer away from /admin/galleries/:gid", async () => {
    const r = makeRouter()
    seedUser("viewer")
    await r.push("/admin/galleries/42")
    expect(r.currentRoute.value.path).toBe("/galleries")
  })

  it("permits admin to visit /admin", async () => {
    const r = makeRouter()
    seedUser("admin")
    await r.push("/admin")
    expect(r.currentRoute.value.path).toBe("/admin")
  })

  it("permits admin to visit /admin/galleries/:gid", async () => {
    const r = makeRouter()
    seedUser("admin")
    await r.push("/admin/galleries/7")
    expect(r.currentRoute.value.path).toBe("/admin/galleries/7")
    expect(r.currentRoute.value.params.gid).toBe("7")
  })

  it("permits admin to visit /admin/users", async () => {
    const r = makeRouter()
    seedUser("admin")
    await r.push("/admin/users")
    expect(r.currentRoute.value.path).toBe("/admin/users")
  })

  it("redirects viewer trying to visit /admin/users", async () => {
    const r = makeRouter()
    seedUser("viewer")
    await r.push("/admin/users")
    expect(r.currentRoute.value.path).toBe("/galleries")
  })

  it("permits viewer to visit /galleries (no admin meta)", async () => {
    const r = makeRouter()
    seedUser("viewer")
    await r.push("/galleries")
    expect(r.currentRoute.value.path).toBe("/galleries")
  })

  it("permits public routes without auth", async () => {
    const r = makeRouter()
    seedUser(null)
    await r.push("/login")
    expect(r.currentRoute.value.path).toBe("/login")
  })
})

describe("AppHeader admin link", () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  function mountHeader() {
    // Mount with a real memory-history router so useRouter() resolves and
    // <router-link> renders as an <a> without stubbing.
    const r = makeRouter()
    return mount(AppHeader, {
      global: {
        plugins: [r],
      },
    })
  }

  it("shows 管理 button for admin users", () => {
    seedUser("admin")
    const w = mountHeader()
    // 管理是 dropdown 按钮；现在 header 还有"工具"按钮，用 findAll 过滤
    const buttons = w.findAll('button[aria-haspopup="menu"]')
    const adminBtn = buttons.find((b) => b.text().includes("管理"))
    expect(adminBtn).toBeTruthy()
  })

  it("hides 管理 button for viewer users", () => {
    seedUser("viewer")
    const w = mountHeader()
    // viewer 不应有"管理"按钮（admin-only 元素）
    const buttons = w.findAll("button")
    const adminBtn = buttons.find((b) => b.text() === "管理")
    expect(adminBtn).toBeUndefined()
  })

  it("hides 管理 button when logged out", () => {
    seedUser(null)
    const w = mountHeader()
    const buttons = w.findAll("button")
    const adminBtn = buttons.find((b) => b.text() === "管理")
    expect(adminBtn).toBeUndefined()
  })

  it("管理 dropdown contains /admin/users link for admin", async () => {
    seedUser("admin")
    const r = makeRouter()
    const w = mount(AppHeader, { global: { plugins: [r] } })
    // 点击"管理"按钮展开 dropdown
    const adminBtn = w.findAll("button").find((b) => b.text() === "管理")!
    await adminBtn.trigger("click")
    expect(w.find('a[href="/admin/users"]').exists()).toBe(true)
  })

  it("管理 dropdown 保留图库入口、不再有独立回收站入口", async () => {
    seedUser("admin")
    const r = makeRouter()
    const w = mount(AppHeader, { global: { plugins: [r] } })
    const adminBtn = w.findAll("button").find((b) => b.text() === "管理")!
    await adminBtn.trigger("click")
    expect(w.find('a[href="/admin/galleries"]').exists()).toBe(true)
    expect(w.find('a[href="/admin/trash"]').exists()).toBe(false)
  })
})

describe("timeline route", () => {
  it("路由表包含 /timeline 且为普通登录可见（无 requiresAdmin）", () => {
    const rec = routes.find((r) => r.path === "/timeline")
    expect(rec).toBeTruthy()
    expect(rec?.meta?.requiresAdmin).toBeUndefined()
  })
})

describe("legacy route redirects", () => {
  it("/admin/trash 重定向到合并页的回收站标签", async () => {
    // 直接用生产路由表构建 memory router（不挂 guard），验证 redirect 记录本身
    const r = createRouter({ history: createMemoryHistory(), routes })
    await r.push("/admin/trash")
    expect(r.currentRoute.value.path).toBe("/admin/galleries")
    expect(r.currentRoute.value.query.tab).toBe("trash")
  })
})
