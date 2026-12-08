import { BaseWrapper } from "@vue/test-utils"

/**
 * 兼容性垫片：@vue/test-utils 2.x（直到最新 2.6.x）的 wrapper 只提供
 * trigger(eventString)，并没有 wrapper.click() 快捷方法。timeline-view 规格
 * 按 task brief 原样在 DOMWrapper 上直接调用 .click()（测试为权威、不可改），
 * 故在 DOM/Vue wrapper 的共同基类原型上补一个等价糖。
 * 纯增量定义：既有测试均使用 trigger("click")，不受影响。
 */
type ClickableBase = {
  trigger: (eventString: string) => Promise<void>
  click?: () => Promise<void>
}

const proto = BaseWrapper.prototype as unknown as ClickableBase
if (!proto.click) {
  proto.click = function click(this: ClickableBase): Promise<void> {
    return this.trigger("click")
  }
}

// 对应的类型层补充：让 wrapper.click() 通过 vue-tsc 严格检查。
declare module "@vue/test-utils" {
  interface BaseWrapper<ElementType extends Node> {
    click(): Promise<void>
  }
}
