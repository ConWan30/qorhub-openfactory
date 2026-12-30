---
name: Fix a bug
does: from a report to a fix that holds
starts: something doesn't do what it should, like a report, a failed check or an error in the logs
done: the cause is gone, a test holds it, and the change is on development
---
# Fix a bug

## 1. See it fail
- By: builder

## 2. Fix
- By: builder
- Uses: check

## 3. Review
- By: reviewer
- Next: fix, when a finding breaks something
- Next: merge, when nothing is open

## 4. Merge
- By: lead
- Uses: check
- Next: end, when it is on `development`

A release comes later and is a maintainer's.
