---
name: Build a feature
does: from a wish to a feature people use
starts: a person says what they want
done: it is on development, the check holds its rules, and a second agent found nothing open
---
# Build a feature

## 1. Agree
- By: lead

## 2. Build
- By: builder
- Uses: design

## 3. Try
- By: builder
- Uses: check
- Next: review, when it works from start to end
- Next: build, when something is missing or broken

## 4. Review
- By: reviewer
- Uses: design
- Next: build, when a finding breaks something
- Next: merge, when nothing is open

## 5. Merge
- By: lead
- Uses: check
- Next: end, when it is on `development`

A release comes later and is a maintainer's.
