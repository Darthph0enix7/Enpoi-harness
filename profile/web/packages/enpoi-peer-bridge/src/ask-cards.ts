/**
 * Shared registry of local approval cards raised for remote asks.
 *
 * A card must stay answerable after the tool that raised it returned, and it
 * must disappear the moment another surface answers first. Both the session
 * follow path and the native exec tools register their cards here so
 * `peer_answer` can withdraw the matching card immediately.
 *
 * @module dsh-enpoi-peer-bridge/ask-cards
 */

/** One local card controller per remote ask id. */
export class LocalAskCards {
  private readonly cards = new Map<string, AbortController>()

  /**
   * Whether a card is already open for this ask.
   * @param askId - remote ask id.
   * @returns true when a card is registered.
   */
  has(askId: string): boolean {
    return this.cards.has(askId)
  }

  /**
   * Register a card controller. A duplicate registration is refused so a
   * resumed follow never stacks a second card for the same ask.
   * @param askId - remote ask id.
   * @param controller - controller whose abort withdraws the card.
   * @returns true when registered.
   */
  register(askId: string, controller: AbortController): boolean {
    if (this.cards.has(askId)) return false
    this.cards.set(askId, controller)
    return true
  }

  /**
   * Withdraw the card for one ask, if any.
   * @param askId - remote ask id.
   * @param reason - abort reason.
   */
  abort(askId: string, reason?: unknown): void {
    const controller = this.cards.get(askId)
    if (controller === undefined) return
    this.cards.delete(askId)
    controller.abort(reason)
  }

  /**
   * Forget a card that settled on its own.
   * @param askId - remote ask id.
   */
  release(askId: string): void {
    this.cards.delete(askId)
  }
}
