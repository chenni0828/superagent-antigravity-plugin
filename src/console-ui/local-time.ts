const clock = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function localTime(stamp: string): string {
  const date = new Date(stamp);
  return Number.isNaN(date.getTime()) ? stamp : clock.format(date);
}

export function timeElement(stamp: string): HTMLTimeElement {
  const time = document.createElement("time");
  time.dateTime = stamp;
  time.textContent = localTime(stamp);
  time.title = clock.resolvedOptions().timeZone + " · " + stamp;
  return time;
}
