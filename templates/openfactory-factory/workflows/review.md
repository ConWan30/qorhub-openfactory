---
name: Review a change
does: a second agent reads each change
starts: a change is ready to merge, and only then, once for a whole feature and not for each part
done: every finding that breaks something is fixed, or answered with a reason by someone other than its author
---
# Review a change

## 1. Read
- By: reviewer
- Next: fix, when a finding breaks something
- Next: end, when nothing is open

## 2. Fix
- By: builder
- Next: read
