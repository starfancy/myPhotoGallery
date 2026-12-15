import { afterEach, describe, expect, it, vi } from "vitest"
import {
  availableStrategyNames,
  fetchDenoiseCapabilities,
  type DenoiseCapabilities,
} from "../lib/adjustments/denoiseCapabilities"

const caps: DenoiseCapabilities = {
  enabled: true,
  strategies: [
    { name: "chroma", available: true, backend: "opencl" },
    { name: "nafnet", available: true, backend: "ort-cuda" },
  ],
  plans: { chroma: "opencl", nafnet: "ort-cuda" },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("availableStrategyNames", () => {
  it("null 与拉取失败回退仅 chroma", () => {
    expect(availableStrategyNames(null)).toEqual(["chroma"])
  })
  it("总开关关闭返回空数组（整块隐藏）", () => {
    expect(availableStrategyNames({ ...caps, enabled: false })).toEqual([])
  })
  it("只列 available 的策略", () => {
    const noNaf = { ...caps, strategies: [caps.strategies[0], { name: "nafnet" as const, available: false, reason: "x" }] }
    expect(availableStrategyNames(noNaf)).toEqual(["chroma"])
  })
  it("双策略可用时全部返回", () => {
    expect(availableStrategyNames(caps)).toEqual(["chroma", "nafnet"])
  })
})

describe("fetchDenoiseCapabilities", () => {
  it("非 200 与网络异常都返回 null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })))
    expect(await fetchDenoiseCapabilities()).toBeNull()
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("net") }))
    expect(await fetchDenoiseCapabilities()).toBeNull()
  })
})
