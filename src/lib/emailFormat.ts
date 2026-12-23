// How names and dates are written, on screen and at the top of a PDF.

import type { Address } from "./email";

export function formatDate(date: string): string {
  const d = new Date(date);
  if (!date || Number.isNaN(d.getTime())) return date;
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}

export const formatAddress = (a: Address) =>
  a.name && a.email ? `${a.name} <${a.email}>` : a.name || a.email;
