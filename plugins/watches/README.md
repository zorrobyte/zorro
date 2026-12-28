# Watches

Reads public HTTPS pages at intervals and tells you when one changes, or when a phrase appears. No model is involved. Watches need the `proactive` plugin, which delivers the notices.

`/watches` shows what each check found, the last attempt and the last success, the next scheduled time and roughly how many scheduled checks were missed. You can pause, resume, cancel or check now there. New watches are made in the chat or at `/desk#watches`.

- **Timetable.** Scheduled times stay on a fixed grid from the first check. "Check now", retries, slow pages and restarts do not move it. After a gap, one check covers all missed times, and the others count as missed. Times during a pause do not count.
- **Retries.** A failed scheduled check is tried again after 30 seconds and then 2 minutes, unless the next one comes first. Three failed scheduled checks in a row give one notice.
- **Evidence.** The last 50 checks of a watch are kept. To say what changed, the first 8,000 characters of the last good reading are kept until the watch ends. A change after them is noticed, but not quoted.
- **Notices.** A notice that was not sent yet is replaced when a later check overtakes it. Notices never quote the page, since the chat model reads them.
- **Limits.** 30 active watches, 15 seconds and 512 KiB per read. Redirects count as failures. Pages are read in full each time: the web plugin offers no conditional requests.
