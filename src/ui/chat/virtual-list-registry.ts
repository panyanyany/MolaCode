import type { VirtualMessageList } from './virtual-message-list';

let activeList: VirtualMessageList | null = null;

/** 注册当前消息区唯一的虚拟列表实例，供 dom/history/outline/user-input 读取而避免循环依赖。 */
export function registerVirtualMessageList(list: VirtualMessageList | null): void {
  activeList = list;
}

/** 读取当前注册的虚拟列表实例；未装配或纯 DOM 单测环境下返回 null。 */
export function getActiveVirtualMessageList(): VirtualMessageList | null {
  return activeList;
}
