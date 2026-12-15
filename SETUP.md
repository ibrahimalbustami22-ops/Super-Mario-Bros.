# DS Library: Cloud Multiplayer

This is a new cloud version of the native LAN host that you confirmed worked. It replaces the need to run a host in Terminal on someone's Mac. Two emulator processes run inside a cloud container, and both players use the GitHub Pages app. Firebase Authentication and Realtime Database provide private rooms and guest claims; the cloud service actually runs the emulator and sends each player's own screen.

No ROMs, BIOS files, Firebase service-account keys or commercial game assets are included. The existing game library and save states are not modified. A selected game is uploaded in chunks to a private temporary cloud session and removed on room cleanup. Multiplayer sessions have temporary saves only. Do not use the service to distribute game files; use your own lawfully obtained game files.

## 1. Upload the code into GitHub

Unzip the ZIP. In your existing repository (main branch), click Add file → Upload files. Upload the **contents** of this archive to the repository root, retaining folder names. Do not upload the outer ZIP itself. The root index.html and library-repair.html are copies of the existing versions with an Online multiplayer link added. Leave all other existing files in place. Include Dockerfile, cloud/, cloud-play/, and .dockerignore (Mac Finder: Command+Shift+Period shows hidden files). The README / setup and test files are optional for deployment.

## 2. Add the new private Firebase rule

Open the existing Firebase project nintendo-ds-online. Keep Anonymous Authentication enabled. In Realtime Database → Rules, **merge** the dsCloudRooms object from cloud/firebase-rules-addition.json as a new child within the existing top-level "rules" object. Do not replace your existing rules, existing multiplayer paths, or other data. Make sure no ancestor grants broad public read/write access (parent permissions take precedence). Publish and test the new path in Firebase's Rules Playground.

These rules prevent other users from reading the room invite unless they are its host or the one authenticated guest who claims it. A 32-character random room code is required. The cloud backend separately authenticates Firebase ID tokens and validates each player's private session key.

## 3. Deploy the native cloud service once

Firebase Realtime Database and GitHub Pages cannot execute the native emulator. A cloud service is required. Google Cloud Run can build the Dockerfile directly from this GitHub repository through the web console; you do not need Terminal.

A parent/guardian or authorized adult should review billing and manage the Google Cloud account. Cloud Run may charge for CPU, RAM, network egress and builds, especially while the game runs. Deploy only after understanding and accepting costs. The following settings minimize the initial deployment footprint but do not guarantee zero cost.

- In the Google Cloud console, open Cloud Run and choose **Create service → Continuously deploy from a repository** (Cloud Build/GitHub). Connect the GitHub repository and set branch main, build type Dockerfile, path Dockerfile. Exact console wording can vary.
- Name the service ds-library-online; choose a region near the players.
- Set CPU to **2 vCPU**, memory **4 GiB**, min instances **0**, max instances **1**, container concurrency **80**, request timeout **300 seconds**.
- Use **instance-based billing / CPU always allocated** while the instance runs, because both emulator processes need CPU between requests.
- Allow unauthenticated Cloud Run invocations: the application verifies Firebase ID tokens for creation and joining, and session keys for gameplay. Keep the runtime service account minimally privileged; no private Firebase key is needed.
- Environment variables: FIREBASE_PROJECT_ID=nintendo-ds-online, APP_ORIGIN=https://ibrahimalbustami22-ops.github.io, MAX_ROOMS=1. Defaults are already in the app.
- Deploy. The Docker build downloads the Linux native melonDS DS core from the official Libretro buildbot, and checks that it loads. The current nightly is not pinned to an immutable hash.
- When ready, visit the generated HTTPS service URL. It should say {"service":"DS Library cloud multiplayer","coreReady":true}.

Official docs: https://docs.cloud.google.com/run/docs/continuous-deployment and https://docs.cloud.google.com/run/docs/configuring/billing-settings

## 4. Connect the GitHub Pages app to the deployed service

Edit cloud-play/config.js in GitHub and replace the empty string with the exact HTTPS Cloud Run service URL, without a path. Commit it to main. Example only: export const CLOUD_URL = 'https://YOUR-SERVICE.run.app';

After Pages republishes, open:
https://ibrahimalbustami22-ops.github.io/Super-Mario-Bros./cloud-play/

The main library also has the new Online multiplayer button.

## 5. Play

- Player 1 selects a game from their library or an owned .nds file, then creates a private room. The file uploads to the cloud; the cloud boots two independent consoles.
- Copy the invite link and send it privately to Player 2. Player 2 opens the link and presses Join room. Player 2 does not need to run a local emulator or a server.
- On both screens, open the game's own local multiplayer mode. Each browser has separate keyboard, touchscreen and controller input.
- During play, the only things moving across the internet are screen images, commands and room metadata. DS wireless packets remain inside the server.
- An inactive player's room expires after two minutes. Maximum duration is two hours. Leaving closes the room and removes its temporary files. A cloud instance restart also ends active rooms.

## Limits and status

- One two-player room at a time by default. Capacity can be increased after benchmarking and understanding cloud costs; do not scale multiple Cloud Run instances without a distributed room-routing design.
- No audio yet, just like the original LAN host. JPEG streaming has network latency and bandwidth overhead.
- 128 MB maximum game size in this initial cloud build.
- The native Mac host was confirmed working by the user. This specific Linux cloud deployment has NOT been built or tested with a real game yet. The local API test uses mocked Firebase authentication and a mock native core, and confirms independent player input, invite/capacity controls, upload handling and cleanup. JavaScript syntax and Python compilation were checked. Firebase rules need to be validated in your project.
- Cloud Run can terminate or replace an instance, so rooms are temporary rather than permanently persistent. Idle cloud deployment can scale to zero and starts when a player creates a room.
