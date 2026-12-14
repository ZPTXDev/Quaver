<h1 align="center" style="border-bottom: none;">Quaver</h1>
<h3 align="center">Simple-to-use music bot with features such as bass boost, nightcore, seek, search, and more.</h3>
<p align="center">
    <img alt="GitHub package.json version (branch)" src="https://img.shields.io/github/package-json/v/zptxdev/quaver/master?color=2a005b&label=stable&style=flat-square">
    <img alt="GitHub package.json version (branch)" src="https://img.shields.io/github/package-json/v/zptxdev/quaver/staging?color=356051&label=staging&style=flat-square">
    <img alt="GitHub package.json version (branch)" src="https://img.shields.io/github/package-json/v/zptxdev/quaver/next?color=46041f&label=next&style=flat-square">
</p>
<p align="center">
    <a href="https://www.codefactor.io/repository/github/zptxdev/quaver/overview/next">
        <img alt="CodeFactor Grade" src="https://img.shields.io/codefactor/grade/github/zptxdev/quaver/next?style=flat-square">
    </a>
    <a href="https://go.zptx.dev/discord">
        <img alt="Discord" src="https://img.shields.io/discord/334654301651730432?label=chat%20with%20us&style=flat-square">
    </a>
</p>

# 🎵 Public Instance

Quaver is available for public use [here](https://go.zptx.dev/InviteQuaver), and its dashboard is
available [here](https://quaver.zptx.dev). Keep in mind that this instance of Quaver will only run the latest stable
version.

# 🚀 Getting Started

## Using Quaver

Quaver utilizes Discord's built-in slash commands, buttons, select menus, modals, and more. After deploying the
commands, type `/` into your chat to list Quaver's commands.

As Quaver is designed to be as user-friendly as possible, users should be able to immediately understand how a function
works within Quaver without having to read any documentation.

## Prerequisites

- Node.js v22.12.0 (or higher) with [pnpm](https://pnpm.io/) 8.15.9

> [!TIP]
> Alternatively, you may use [Bun](https://bun.com/) v1.3.2 (or higher) instead of Node.js and pnpm.

- [Lavalink](https://github.com/lavalink-devs/Lavalink) v4 (or higher)
    - [youtube-source plugin](https://github.com/lavalink-devs/youtube-source#plugin) installed
    - [LavaSrc plugin](https://github.com/topi314/LavaSrc#lavalink-usage) installed
    - [java-timed-lyrics plugin](https://github.com/DuncteBot/java-timed-lyrics#using-with-lavalink) installed

> [!NOTE]
> Please note the connection details of your Lavalink instance. You will need to specify them in `settings.json` later.

- Bot token from [Discord](https://discord.com/developers/applications)

## Setup

1. Download the latest release from [here](https://github.com/ZPTXDev/Quaver/releases/latest/download/quaver-release.zip)
2. Extract the contents of the ZIP file
3. Run `bun i --production` or `pnpm i --prod` to install packages required to run Quaver
4. Make a copy of `settings.example.json` and rename it to `settings.json`
5. Edit the fields in `settings.json` as necessary

> [!TIP]
> Refer to [CONFIGURATION.md](CONFIGURATION.md) for a detailed explanation on configuration.

6. Run `bun run slash:register:global` or `pnpm run slash:register:global` to deploy slash commands
7. Run `bun run start` or `pnpm start` to start Quaver

> [!WARNING]
> Please use only one package manager (Bun or pnpm) to avoid potential issues.

# ❔ FAQ

## Can I get in trouble with Google/YouTube for using this?

I cannot guarantee anything. However, the chances of getting into legal trouble is slim if your bot is used privately. I
would still exercise caution when hosting any music bot.

## Can you add x feature to Quaver?

I'll consider it! Submit an issue [here](https://github.com/ZPTXDev/Quaver/issues) and I'll be happy to take a look.

## I changed the language through the `/settings` command. Why isn't it updating in slash commands?

Slash commands are defined when running `bun run slash:register:global` or `pnpm run slash:register:global`.

This means that slash command descriptions will follow the language set in `settings.json` (`defaultLocaleCode` key),
and not the language set through the `/settings` command.

## I changed `defaultLocaleCode`, but it isn't updating in slash command descriptions. Why?

You need to re-deploy the commands using `bun run slash:register:global` or `pnpm run slash:register:global` for the new locale to take effect.

Due to Discord's limitations and the localizations we have, we don't currently use Discord's localized command name &
description functionality. This may be worked on in the future.

## Can I control Quaver from some kind of website/dashboard?

Yes! As of **5.0.0**, Quaver has a web dashboard add-on available [here](https://github.com/ZPTXDev/Quaver-Web). Please
note that this is an optional addon and is not required to run Quaver normally.

## What happened to Spotify support?

As of **7.0.2**, Spotify support is provided through Lavalink. Please use
the [LavaSrc plugin](https://github.com/topi314/LavaSrc) with Lavalink to enable Spotify support.

## Lyrics aren't showing up. What do I do?

Make sure you have the [java-timed-lyrics plugin](https://github.com/DuncteBot/java-timed-lyrics#using-with-lavalink)
installed, and ensure `plugins.lavasrc.lyrics-sources` is defined in your
[Lavalink configuration](https://github.com/topi314/LavaSrc?tab=readme-ov-file#configuration). Quaver uses a combination
of both plugins to fetch and display lyrics.

## What's "Quaver Music"? I see it as a source but I'm not sure how to configure it in my own instance.

Quaver Music refers to a Lavalink plugin utilising a Navidrome library for music streaming.

At this time, the plugin is not publicly available and the source is only available on public instances of Quaver.

# 💬 Translating

Take a look at our [Crowdin project](https://translate.zptx.dev).

# 📝 Contributing

Refer to [CONTRIBUTING.md](CONTRIBUTING.md).

# 🧪 Testing

Quaver uses [Vitest](https://vitest.dev/) for unit testing. The test suite runs out of the box without manual configuration and covers schemas, core handlers, guild features, settings, background services, the built-in Lavalink v4 client and cluster failover, music events, and utilities across 33 test files. See [TESTING.md](TESTING.md) for full details.

## Running Tests

```bash
# Run tests in watch mode
pnpm test

# Run tests once
pnpm run test:run

# Run tests with UI
pnpm run test:ui

# Run tests with coverage
pnpm run test:coverage
```

## Writing Tests

Tests are located in `__tests__` directories next to the modules they test. For example:
- `src/lib/util/__tests__/util.test.ts` - Tests for `src/lib/util/util.ts`
- `src/lib/locales/__tests__/locales.test.ts` - Tests for `src/lib/locales/index.ts`

When writing tests:
- Use semantic test descriptions
- Test both success and failure cases
- Keep tests isolated and independent using mocks and fake timers rather than live Discord/Lavalink connections

## Compatibility

The test suite works with both Node.js (via `pnpm`) and Bun (`bun run test:run` / `bun run test:coverage`, rather than `bun test`). Vitest was chosen for its TypeScript support, module mocking, and cross-runtime compatibility.
