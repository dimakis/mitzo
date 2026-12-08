import { useSyncExternalStore } from 'react';

/**
 * One app-level host owns Seat info and the bind dialog, so menus and rows can
 * open them and close themselves without unmounting the dialog.
 */
export type SeatDialogState =
  | { kind: 'info'; seatId: string }
  | { kind: 'bind'; chatId: string; chatTitle: string }
  /** Manage seats: add, reorder, archive, restore and delete. */
  | { kind: 'manage' }
  /** Create (seatId null) or edit one seat; `back` returns to the dialog that opened it. */
  | { kind: 'edit'; seatId: string | null; back?: 'manage' | 'info' }
  /** Edit the seat's term and worker charters; Back returns to Seat info. */
  | { kind: 'charter'; seatId: string }
  | null;

let state: SeatDialogState = null;
const listeners = new Set<() => void>();
function set(next: SeatDialogState) {
  state = next;
  for (const listener of listeners) listener();
}

export const openSeatInfo = (seatId: string) => set({ kind: 'info', seatId });
export const openSeatBind = (chatId: string, chatTitle: string) =>
  set({ kind: 'bind', chatId, chatTitle });
export const openSeatManager = () => set({ kind: 'manage' });
export const openSeatEditor = (seatId: string | null, back?: 'manage' | 'info') =>
  set({ kind: 'edit', seatId, back });
export const openSeatCharter = (seatId: string) => set({ kind: 'charter', seatId });
export const closeSeatDialog = () => set(null);

export function useSeatDialog(): SeatDialogState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => null,
  );
}
