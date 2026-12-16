GH TRANSFER: SETUP GUIDE
========================

GH Transfer is a Windows app that copies files and folders from OneDrive to Google Drive
(and the other way if you need it). You sign in to your accounts inside the app. Files go
straight from Microsoft to Google through your laptop; nothing is stored anywhere else.
Your originals are never changed or deleted.

Before the first run you make two free "sign-in keys": one at Microsoft, one at Google.
This is a one-time job of about 20 minutes. Do it while signed in as the admin of each.


PART A. MICROSOFT SIGN-IN KEY (Microsoft Entra)
-----------------------------------------------
1. Go to https://entra.microsoft.com and sign in with your Microsoft 365 admin account.
2. In the left menu open "App registrations" (under Entra ID, or Identity > Applications),
   then press "New registration".
3. Name: GH Transfer
4. Supported account types: pick "Accounts in any organizational directory and personal
   Microsoft accounts". This covers your company account and a personal Microsoft account.
   (The app won't sign in if you pick "this organizational directory only".)
5. Redirect URI: choose the platform "Public client/native (mobile & desktop)" and type
   exactly:   http://localhost
6. Press Register.
7. On the page that opens, copy "Application (client) ID". Keep it for Part C.
8. Open "API permissions" > "Add a permission" > "Microsoft Graph" > "Delegated permissions".
   Tick: Files.ReadWrite.All, offline_access, openid, profile, email (User.Read is already there).
   Press "Add permissions".
9. Still on API permissions, press "Grant admin consent for <your organization>" and Yes.
   This lets company accounts sign in without being blocked. A personal Microsoft
   account will just be asked once to allow access when you sign in.
   Nothing to create under "Certificates & secrets": the app doesn't need a secret.


PART B. GOOGLE SIGN-IN KEY (Google Cloud)
-----------------------------------------
1. Go to https://console.cloud.google.com and sign in with your Google Workspace admin account.
2. At the top, open the project picker > "New project". Name: GH Transfer > Create, then select it.
3. Open "APIs & Services" > "Library", search "Google Drive API", open it and press Enable.
4. Open "Google Auth Platform" (also called "OAuth consent screen") and press "Get started".
   - App name: GH Transfer. User support email: your email.
   - Audience: choose ONE of these:
       Internal  = only accounts in your Google Workspace can sign in. Simplest: no warnings,
                   no expiry. Choose this if you only copy into your Workspace Google Drive.
       External  = any Google account, including a personal Gmail. Then open "Audience" and,
                   under "Test users", add each Gmail address you will use.
   - Contact email: your email. Agree to the policy and press Create.
5. (External only) While the app shows "Testing", Google asks you to sign in again every
   7 days. To stop that, on the Audience page press "Publish app". Google then shows a
   "Google hasn't verified this app" screen when you sign in: press "Advanced" and
   "Go to GH Transfer". That's expected for an app you made for your own use.
6. Open "Clients" > "Create client".
   - Application type: Desktop app. Name: GH Transfer. Press Create.
   - Copy the "Client ID" and the "Client secret". Keep them for Part C.
7. Only if Google later says your organization blocks the app: go to https://admin.google.com >
   Security > Access and data control > API controls > Manage third-party app access >
   "Configure new app", search for your Client ID and set it to "Trusted".


PART C. INSTALL AND FIRST RUN
-----------------------------
1. Download "GH-Transfer-Setup" (the .exe) from the newest release at
   https://github.com/msaligumba-hub/ghtransfer/releases and double-click it.
   Windows may say "Windows protected your PC" because the app isn't signed by a company.
   Press "More info" > "Run anyway". Pick where to install (the suggested place is fine)
   and press Install. It adds GH Transfer to the Start menu and the Desktop.
   If you used the older zip version, you can delete its folder. Your keys, accounts
   and copy progress carry over, because they are kept in your Windows user folder.
2. Open GH Transfer from the Start menu or the Desktop.
3. Press Settings. Paste the Google client ID, Google client secret and Microsoft
   application (client) ID. Press Save.
4. Press Accounts > "Add Microsoft account". Your browser opens: sign in, then close
   that tab and go back to the app. Do the same with "Add Google account" and allow
   access to Google Drive when asked. Add as many accounts as you like.


PART D. COPYING
---------------
1. The left side shows OneDrive, the right side Google Drive. Pick the account at the top
   of each side. On Google you can also pick a shared drive.
2. On the right, double-click your way into the folder you want the files in
   (or press "New folder" to make one).
3. On the left, tick the files or folders to copy. Folders are copied with everything inside.
4. Press "Copy ->". Progress, speed and time left show at the bottom. Press Details to see
   anything skipped or any problem.
5. If a copy stops or has problems, press Resume (or Try again). Files already copied are
   never copied twice.

Good to know
- Settings > "When a file with the same name is already there": Skip (default) is best.
- Word, Excel and PowerPoint files stay as Office files in Google Drive (Drive opens them
  fine). Tick the option in Settings if you want them turned into Google Docs/Sheets/Slides.
- Copying the other way, Google Docs, Sheets and Slides become Word, Excel and PowerPoint
  files, and Google Drawings become PDFs. Google Forms and Sites can't be copied.
- OneNote notebooks can't be copied as files and are skipped (they show under Details).
- File dates are kept. Sharing settings and old versions are not copied.
- Your OneDrive files are only read. Nothing is moved or deleted.


PART E. COPYING A LOT (FOR EXAMPLE 1 TB)
----------------------------------------
Before you start
- Check there is room in Google. In the Google Admin console, open Storage and look at how
  much is free. You need a bit more free than the size of what you copy.
  GH Transfer also checks and shows a warning if it looks too small.
- Plug the laptop in. GH Transfer keeps Windows from going to sleep while it copies, but
  closing the lid can still put a laptop to sleep. Keep the lid open, or in Windows go to
  Control Panel > Power Options > "Choose what closing the lid does" and set
  "When I close the lid" (Plugged in) to "Do nothing".
- Use a wired connection if you can. Wi-Fi works but is usually slower.
- Copy one big folder at a time, or a few at most. Each copy waits for the one before it.

How long it takes
- Your internet upload speed decides it. Every file goes down to the laptop and up to
  Google. Rough times for 1 TB:
    100 Mbps upload: about 30 hours (this includes the daily Google limit below)
     50 Mbps upload: about 2 to 3 days
     20 Mbps upload: about 6 days
  You can check your upload speed at fast.com (press "Show more info").
- The time left shown in the app gets more accurate after the first few minutes.

Google's daily limit
- Google lets each account upload 750 GB per day. When GH Transfer gets close, it shows
  "Paused" with the time it carries on, then carries on by itself. Leave the app open.
- Uploads from other apps on the same Google account count toward the same limit.

If something interrupts it
- Internet drops: the copy shows "Waiting for the internet" and carries on when it is back.
- You close GH Transfer, Windows restarts, or the laptop sleeps: open GH Transfer again.
  The copy carries on where it left off, even in the middle of a big file.
- Google Drive gets full, or an account needs signing in again: the copy stops and says
  why. Fix that, then press Resume.

Google Drive limits to know
- One file can be up to 5 TB.
- A shared drive can hold about 400,000 files and folders in total. My Drive has no such
  small limit, so for a very large number of files, My Drive is the safer place.


PART F. FINISH REPORT AND FINAL CHECK
-------------------------------------
- When a copy finishes, GH Transfer does a final check: it looks at the destination and
  makes sure every copied file is there with the same size. Word, Excel and PowerPoint
  files turned into Google Docs, Sheets or Slides are checked by name only, because
  converting changes their size.
- The result shows on the copy. If a file is missing or a different size, it is listed
  as a problem and "Try again" copies it again (replacing the wrong one).
- A finish report is saved as a spreadsheet in Documents > GH Transfer reports. It lists
  every file as Copied, Skipped (with the reason) or Problem, with sizes and totals for
  both sides. Press "Open report" on the copy to open it in Excel.
- If a file with the same name is already at the destination but its size is different,
  it is skipped and the report says so, so nothing of yours is overwritten. To replace
  those, set "Replace the one that's there" in Settings and press Try again.


PART G. UPDATES
---------------
- GH Transfer checks for a new version when it opens and every few hours. When there is
  one, a green bar at the top says so. Press Download, then "Restart to update".
- It never restarts in the middle of a copy. If a copy is running, the update waits and
  installs as soon as the copies finish.
- Your keys, accounts, settings and copy progress stay as they are after an update.
- Settings shows the version you have and a "Check for updates" button.
