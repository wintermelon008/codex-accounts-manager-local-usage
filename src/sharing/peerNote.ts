export function normalizePeerNote(note: string): string {
  return note.trim().slice(0, 80);
}
