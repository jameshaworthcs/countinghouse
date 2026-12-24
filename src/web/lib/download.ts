// Files the server makes (an iXBRL file, a dividend voucher), saved from the page. Fetched first, so a
// refusal is said on the page and never saved as if it were the file.

import { api } from './api';

/** Save text the page holds as a file. It goes nowhere but the browser's own downloads. */
export function saveText(text: string, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // After the browser has taken it.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Fetch a text file from the API and save it. Throws the server's own words when it is refused. */
export async function download(path: string, name: string, type: string): Promise<void> {
  saveText(await api<string>(path), name, type);
}
