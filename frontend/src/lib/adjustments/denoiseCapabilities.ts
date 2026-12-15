/** 降噪能力清单：挂载时拉一次，失败回退仅 chroma（编辑器永不因该请求不可用）。 */
export interface DenoiseCapability {
  name: "chroma" | "nafnet"
  available: boolean
  backend?: string
  reason?: string
}

export interface DenoiseCapabilities {
  enabled: boolean
  strategies: DenoiseCapability[]
  plans: Record<string, string | null>
}

export async function fetchDenoiseCapabilities(): Promise<DenoiseCapabilities | null> {
  try {
    const res = await fetch("/api/denoise/capabilities")
    if (!res.ok) return null
    return (await res.json()) as DenoiseCapabilities
  } catch {
    return null
  }
}

export function availableStrategyNames(caps: DenoiseCapabilities | null): string[] {
  if (!caps || !caps.enabled) return caps?.enabled === false ? [] : ["chroma"]
  return caps.strategies.filter((s) => s.available).map((s) => s.name)
}
