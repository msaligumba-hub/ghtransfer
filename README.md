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

Raise `version` in `package.json` (for example 0.3.1 to 0.3.2) and push to `main`. That's all.
The Release workflow (Actions tab) tests, builds the installer, makes the tag `v` plus the
version and publishes the release with the installer and `latest.yml`. Installed copies of the
app find it on their next check. A push that doesn't raise the version releases nothing.
