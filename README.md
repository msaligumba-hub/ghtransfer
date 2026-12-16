# GH Transfer

A Windows desktop app that copies files and folders from OneDrive to Google Drive (and back),
with several Microsoft and Google accounts signed in at once. Files go straight from one
service to the other through your own computer. Originals are never changed.

- Copies whole folders, keeps dates, and turns Google Docs, Sheets and Slides into Office files.
- Built for big moves: pauses at Google's 750 GB a day and carries on by itself, resumes after
  a restart or a dropped connection (even mid-file), and skips files already copied.
- Final check after each copy, and a finish report (a spreadsheet of every file).
- Updates itself from this repository's releases.

The setup guide is in [SETUP.md](SETUP.md). Sign-in keys are entered in the app's Settings
and kept on your computer; none are stored in this repository.

## Building

```
npm ci
npm test
npm start             # run from source
npm run dist:win      # build the Windows installer into dist/
```

## Releasing a new version

1. Raise `version` in `package.json` (for example 0.3.0 to 0.3.1) and push to `main`.
2. On GitHub, open Releases > "Draft a new release". Under "Choose a tag", type the new tag,
   `v` plus the version (for example `v0.3.1`), and pick "Create new tag on publish".
   Target: `main`. Add a short note on what changed, then press "Publish release".
3. The Release workflow (Actions tab) builds the installer and attaches it to the release,
   with `latest.yml`. Installed copies of the app find it on their next check.

Use a new tag every time. A tag that doesn't match the version in `package.json` stops the
build with a message saying which tag to use.
