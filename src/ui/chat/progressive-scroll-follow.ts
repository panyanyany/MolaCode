/** 按一次分批重绘保留用户的贴底意图。内容增高和程序化滚动不会修改它。 */
export class ProgressiveScrollFollow {
  private downwardInput: { source: string; scrollTop: number; expiresAt: number } | null = null;
  /** 明确的上滚/定位意图优先于几何近底，避免内容增高后被误判为应当跟随。 */
  private userScrollIntent = false;
  intentSource: string | null = null;

  constructor(readonly epoch: number, public following: boolean, userScrollIntent = false) {
    this.userScrollIntent = userScrollIntent;
  }

  /** 上滚立即交还阅读位置；向下输入等实际滚动进入近底区才恢复。 */
  onUserScroll(direction: 'up' | 'down', source: string, scrollTop: number, nearBottom: boolean, now: number): void {
    this.intentSource = source;
    this.downwardInput = direction === 'down' && !nearBottom ? { source, scrollTop, expiresAt: now + 1200 } : null;
    if (direction === 'up') this.userScrollIntent = true;
    if (direction === 'up' || nearBottom) this.following = direction === 'down';
    if (this.following) this.userScrollIntent = false;
  }

  /** 同一短时手势可以跨多个滚动事件，程序化写入单独更新参考点。 */
  onScroll(scrollTop: number, nearBottom: boolean, now: number): void {
    const input = this.downwardInput;
    if (!input) return;
    if (now > input.expiresAt) this.downwardInput = null;
    else if (scrollTop > input.scrollTop && nearBottom) this.setFollowing(true, input.source);
    else input.scrollTop = scrollTop;
  }

  /** 上方插入历史也会让 scrollTop 增大，后续 scroll 事件不能把这段位移算成下滚。 */
  onBatchScrollRestore(scrollTop: number): void {
    if (this.downwardInput) this.downwardInput.scrollTop = scrollTop;
  }

  /** 显式定位由调用方提供目标；它可以覆盖当前手势和跟随状态。 */
  setFollowing(following: boolean, source: string): void {
    this.following = following;
    this.intentSource = source;
    this.userScrollIntent = !following;
    this.downwardInput = null;
  }

  /** 当前回合是否有明确离开贴底的用户/定位意图。 */
  hasUserScrollIntent(): boolean {
    return this.userScrollIntent;
  }
}
