# Search

⌘F (Ctrl+F outside terminals) finds in the conversation in focus, ⌘K everywhere. ⌘F once more is the browser's own search. The pane's menu has "Find in this conversation" for
hands without a keyboard.

- **No index.** Each server reads the words of its own conversations into memory (`server/claude/search.ts`): what the person wrote, what Claude answered, questions and their answers. That is
  little: a gigabyte of transcripts holds four to six million characters of words. Reading it takes under a second, the heap grows by some 15 MB, and a search takes 5 to 20 ms. Twenty seconds after the
  start it reads them, later only what was added. Nothing is written to disk, so no second copy of whatever is in a transcript exists. SQLite's FTS5 was as fast and is not in every Node.
- **Steps** (commands, files, what they printed) are read when they are searched, kept as buffers outside the heap, and let go of five minutes after the last search of them.
- **Agents' conversations are not searched.** They can be many times what the main ones are.
- **Limits**: 48 million characters of words and 160 MB of steps per server. Beyond that the oldest conversations are left out, and the answer says from when.
- Every word has to be there, `"in quotes"` as it is. Whole words go before the beginnings of words, those before the insides. A conversation where all of it is in one message goes before
  one where it is spread out; then how well, how often and how recent. It matches words, not meanings.
- **What is found**: everything on the list, archived or not, and what was removed from it as long as Claude Code keeps the transcript (`cleanupPeriodDays`). Not found: scripts (`claude -p`)
  and removed sessions named `zz-…`, which is how sessions of tests are called. A fork has what the first one said as well; it is found once, in the one that was used last.
- The ids of what is found are those of the items in the chat, so a click goes to that message. One that was taken back since is not there: the chat goes to where it was.
- **Find** narrows conversations by machine, by whom and by when, and adds the steps. From 1000 px on there is a preview beside the list: what was said around the place (`search/around`,
  from memory), the end of a session, or a picture. Enter on a step opens it in the panel, with the chat at its place.
- **A far jump** loads everything from there to the end (for a 300 MB conversation 10 MB in 22 pages, well under a second) and draws a stretch around the place, with more in both directions as one scrolls.
- `POST search` and `search/around`, so that what is searched for is in no log of addresses.
- **Downloads** (`GET downloads`) comes from the same reading: what Claude sent with SendUserFile in any conversation, each file once, only those still on disk, the newest 120 pictures and 120 other files. Not what agents sent.
