export type Row = {
  id: string;
  name: string;
  archived: boolean;
};

export function exportRows(rows: readonly Row[]): string {
  void rows;
  return "";
}
