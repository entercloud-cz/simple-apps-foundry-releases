/**
 * The failure catalogue (US09.05): for every check rule (PC001 and up, rules.ts) a plain-language
 * explanation in English and Czech and a prompt for the developer's AI agent. The portal shows
 * them next to a failed check and in the failure mail, `platform rules --explain` prints them, and
 * docs/user-guide/check-catalogue.{en,cs}.md is generated from them, so there is one text. The
 * provisioning pipeline's failure codes (PE001...PE010, ADR-0064) are here too, without prompts.
 *
 * Czech follows the portal's rules (ADR-0018): informal "ty", plain words, no Azure jargon where a
 * plain word exists. English is the source language.
 *
 * Browser-safe on purpose (package.json exports "./explanations"): no Node imports, so the portal's
 * SPA bundles it. Keep it that way.
 *
 * The prompts are written for the check, not for one finding: the portal knows a finding's rule,
 * file and line, never its message (a secret finding's message quotes part of the value).
 * checkAiPrompt() puts what the portal knows around the rule's text. The CLI's own per-finding
 * `aiPrompt` (checks/*.ts) stays richer: it has the message.
 */
import { canonicalRuleId } from "./rules.js";

export type ExplanationLanguage = "en" | "cs";
export type LocalizedText = Record<ExplanationLanguage, string>;

export interface CheckExplanation {
  /** What the check is, as a short statement of the problem: "The container would run as root". */
  title: LocalizedText;
  /** What it found and why the platform cares: one to three sentences. */
  text: LocalizedText;
  /** What to do, in plain words. */
  fix: LocalizedText;
  /** The instruction for an AI agent, without the framing checkAiPrompt() adds. */
  prompt: LocalizedText;
  /**
   * For a public website (ADR-0080, amended 2026-11-30), where it differs from an app: the parts it has replace the
   * app's. A website has no server, no secret values, no CHANGELOG and no Docker build, so a rule about those says
   * something else to its owner.
   */
  website?: Partial<Pick<CheckExplanation, "title" | "text" | "fix" | "prompt">>;
}

/** What an explanation is for: an app's repository, or a public website's (ADR-0080). */
export type CheckKind = "app" | "website";

/**
 * Explanations of the delivery pipeline's own checks (not rules of `platform check`). The `website-*` ones are a
 * public website's publish (ADR-0080, amended 2026-11-30): the portal and `platform deploy status` show them for a
 * failed publish instead of the app's `deployment`, from the reason its publish job wrote (website-failure.json).
 */
export const PIPELINE_CHECK_IDS = ["scan-gate", "deployment", "capacity-reservation", "website-secret", "website-not-ready", "website-content", "website-publish"] as const;
export type PipelineCheckId = (typeof PIPELINE_CHECK_IDS)[number];

/** The rules of `platform check`, by ID. Every ID in RULES has an entry (test/explanations.test.ts). */
export const RULE_EXPLANATIONS: Readonly<Record<string, CheckExplanation>> = {
  PC001: {
    title: { en: "platform.yaml is missing or can't be read", cs: "Soubor platform.yaml chybí nebo ho nejde přečíst" },
    text: {
      en: "The platform reads how your app runs (its port, health paths and settings) from platform.yaml in the repository root. The file is missing or isn't valid YAML, so nothing else can be checked or deployed.",
      cs: "Platforma z platform.yaml v kořeni repozitáře čte, jak aplikace běží (port, adresy kontroly zdraví, nastavení). Soubor chybí nebo to není platné YAML, takže se nedá nic dalšího zkontrolovat ani nasadit.",
    },
    fix: {
      en: "Create or repair platform.yaml in the repository root. The file from the starter template is the best example.",
      cs: "Vytvoř nebo oprav platform.yaml v kořeni repozitáře. Nejlepším vzorem je soubor ze startovací šablony.",
    },
    prompt: {
      en: "Create or repair platform.yaml in the repository root. It must be valid YAML with schemaVersion and the registered app slug, following the platform.yaml schema (see the app-contract-and-docker skill). Change nothing else.",
      cs: "Vytvoř nebo oprav platform.yaml v kořeni repozitáře. Musí to být platné YAML se schemaVersion a zaregistrovanou zkratkou aplikace podle schématu platform.yaml (viz skill app-contract-and-docker). Nic jiného neměň.",
    },
  },
  PC002: {
    title: { en: "A setting in platform.yaml isn't valid", cs: "Nastavení v platform.yaml není platné" },
    text: {
      en: "platform.yaml has a value of the wrong type or outside the allowed range, or a setting the platform doesn't know. The file and line are shown next to the check.",
      cs: "V platform.yaml je hodnota špatného typu nebo mimo povolený rozsah, nebo nastavení, které platforma nezná. Soubor a řádek vidíš u kontroly.",
    },
    fix: {
      en: "Correct that setting. Running `platform check` on your computer prints the exact message.",
      cs: "Nastavení oprav. Přesnou zprávu vypíše `platform check` u tebe v počítači.",
    },
    prompt: {
      en: "Fix the setting in platform.yaml that doesn't match the schema (run `platform check` to see which setting and line). Keep every other setting unchanged.",
      cs: "Oprav nastavení v platform.yaml, které nesedí se schématem (`platform check` ukáže, které nastavení a na jakém řádku). Všechna ostatní nastavení nech beze změny.",
    },
  },
  PC003: {
    title: { en: "The settings in platform.yaml contradict each other", cs: "Nastavení v platform.yaml si odporují" },
    text: {
      en: "The file is valid, but its settings don't fit together. For example a secret is used in env but isn't listed in secrets, the app name is reserved, minReplicas is larger than maxReplicas, or an environment variable appears twice.",
      cs: "Soubor je platný, ale jeho nastavení k sobě nesedí. Třeba tajná hodnota je použitá v env, ale není v seznamu secrets, název aplikace je rezervovaný, minReplicas je větší než maxReplicas, nebo se jedna proměnná prostředí opakuje.",
    },
    fix: {
      en: "Make the settings consistent. `platform check` prints which settings clash.",
      cs: "Uprav nastavení tak, aby si neodporovala. Které se perou, vypíše `platform check`.",
    },
    prompt: {
      en: "platform.yaml is valid but inconsistent (for example a secret used in env but missing from secrets, minReplicas above maxReplicas, a duplicate environment variable). Run `platform check` to see the exact conflict and fix it without changing anything else.",
      cs: "platform.yaml je platný, ale nekonzistentní (například tajná hodnota použitá v env, která chybí v secrets, minReplicas nad maxReplicas, duplicitní proměnná prostředí). `platform check` ukáže přesný rozpor, oprav ho a nic jiného neměň.",
    },
  },
  PC004: {
    title: { en: "platform.yaml sets a variable that is only for your computer", cs: "platform.yaml nastavuje proměnnou, která patří jen do tvého počítače" },
    text: {
      en: "DEV_FAKE_USER and DEV_FAKE_ROLES pretend that someone is signed in, and DATABASE_PASSWORD signs in to a database on your computer. They are for local development only. On the platform people sign in for real and the app reaches its database without a password. A starter app stops at start-up when one it uses is set there, and an app that used the fake user would let anybody in.",
      cs: "DEV_FAKE_USER a DEV_FAKE_ROLES předstírají, že je někdo přihlášený, a DATABASE_PASSWORD přihlašuje k databázi u tebe v počítači. Jsou jen pro vývoj u tebe. Na platformě se lidé přihlašují doopravdy a aplikace se ke své databázi dostane bez hesla. Startovací aplikace při startu skončí, když tam najde proměnnou, kterou používá, a aplikace, která by použila falešného uživatele, by pustila dovnitř kohokoli.",
    },
    fix: {
      en: "Remove the entry from platform.yaml (runtime.env or environments.<name>.env). Keep the value in your .env file, which stays on your computer.",
      cs: "Smaž ten záznam z platform.yaml (runtime.env nebo environments.<jméno>.env). Hodnotu si nech v souboru .env, který zůstává jen u tebe v počítači.",
    },
    prompt: {
      en: "platform.yaml sets DEV_FAKE_USER, DEV_FAKE_ROLES or DATABASE_PASSWORD under runtime.env or environments.<name>.env. They are for local development only. Remove those entries (keep them in the git-ignored .env if you need them locally) and change nothing else.",
      cs: "platform.yaml nastavuje DEV_FAKE_USER, DEV_FAKE_ROLES nebo DATABASE_PASSWORD v runtime.env nebo environments.<jméno>.env. Patří jen k vývoji u tebe v počítači. Ty záznamy smaž (lokálně si je nech v .env, který git ignoruje) a nic jiného neměň.",
    },
  },
  PC010: {
    title: { en: "The Dockerfile is missing", cs: "Chybí Dockerfile" },
    text: {
      en: "The platform builds your app from a Dockerfile in the repository, or from the path set in build.dockerfile. It wasn't found, or it's empty or outside the repository.",
      cs: "Platforma sestavuje aplikaci z Dockerfile v repozitáři nebo z cesty nastavené v build.dockerfile. Nenašla ho, nebo je prázdný, nebo leží mimo repozitář.",
    },
    fix: {
      en: "Add a Dockerfile (the starter has one), or point build.dockerfile and build.context in platform.yaml to the right place.",
      cs: "Přidej Dockerfile (ve startovací šabloně je) nebo v platform.yaml nasměruj build.dockerfile a build.context na správné místo.",
    },
    prompt: {
      en: "Create or fix the Dockerfile (or the build.dockerfile and build.context settings in platform.yaml) following the app-contract-and-docker skill. The image must build the app and start it listening on the PORT variable.",
      cs: "Vytvoř nebo oprav Dockerfile (nebo nastavení build.dockerfile a build.context v platform.yaml) podle skillu app-contract-and-docker. Image musí aplikaci sestavit a spustit ji tak, aby poslouchala na portu z proměnné PORT.",
    },
  },
  PC011: {
    title: { en: "The base image isn't pinned to an exact version", cs: "Základní image není zafixovaný na přesnou verzi" },
    text: {
      en: "A FROM line in the Dockerfile uses a floating image such as latest, node:22 or no tag at all. Such an image changes without notice, so the same code can build differently tomorrow and a vulnerability can't be traced to a version.",
      cs: "Řádek FROM v Dockerfile používá pohyblivý image, třeba latest, node:22 nebo žádný tag. Takový image se mění bez upozornění, takže se stejný kód zítra může sestavit jinak a zranitelnost nejde dohledat k verzi.",
    },
    fix: {
      en: "Pin every FROM to an exact version such as node:22.11.0-alpine, or to a digest (@sha256:…).",
      cs: "Každý FROM zafixuj na přesnou verzi, třeba node:22.11.0-alpine, nebo na digest (@sha256:…).",
    },
    prompt: {
      en: "In the Dockerfile, pin every FROM to an exact version tag (x.y.z, for example node:22.11.0-alpine) or an @sha256 digest. Keep the same image flavour (alpine, slim, …). Don't use latest or a tag that names only a major version.",
      cs: "V Dockerfile zafixuj každý FROM na přesný tag verze (x.y.z, například node:22.11.0-alpine) nebo na digest @sha256. Zachovej stejnou variantu image (alpine, slim, …). Nepoužívej latest ani tag, který uvádí jen hlavní verzi.",
    },
  },
  PC012: {
    title: { en: "The container would run as root", cs: "Kontejner by běžel jako root" },
    text: {
      en: "The last stage of the Dockerfile doesn't switch to a normal user, so the app would run with full rights inside its container. The platform only runs apps as a non-privileged user.",
      cs: "Poslední stage Dockerfile nepřepíná na běžného uživatele, takže by aplikace uvnitř kontejneru běžela s plnými právy. Platforma spouští aplikace jen pod neprivilegovaným uživatelem.",
    },
    fix: {
      en: "Create a user in the Dockerfile and add a USER line for it just before CMD or ENTRYPOINT. Make sure that user can read the app files.",
      cs: "V Dockerfile vytvoř uživatele a těsně před CMD nebo ENTRYPOINT přidej řádek USER. Ověř, že ten uživatel smí číst soubory aplikace.",
    },
    prompt: {
      en: "Change the Dockerfile so the final stage runs as a non-root user: create a user (for example app), give it ownership of the app files and add USER app just before CMD or ENTRYPOINT.",
      cs: "Uprav Dockerfile tak, aby poslední stage běžela pod uživatelem bez práv roota: vytvoř uživatele (například app), dej mu vlastnictví souborů aplikace a těsně před CMD nebo ENTRYPOINT přidej USER app.",
    },
  },
  PC013: {
    title: { en: "The port in the Dockerfile doesn't match platform.yaml", cs: "Port v Dockerfile nesedí s platform.yaml" },
    text: {
      en: "EXPOSE or ENV PORT in the Dockerfile names another port than runtime.port in platform.yaml (8080 unless you changed it). The platform sends traffic to runtime.port, so the app wouldn't receive it.",
      cs: "EXPOSE nebo ENV PORT v Dockerfile uvádí jiný port než runtime.port v platform.yaml (8080, pokud jsi ho neměnil). Platforma posílá provoz na runtime.port, takže by ho aplikace nedostala.",
    },
    fix: {
      en: "Make them agree. The simplest way is to remove ENV PORT, let the app read the PORT variable, and keep EXPOSE equal to runtime.port.",
      cs: "Sjednoť je. Nejjednodušší je smazat ENV PORT, nechat aplikaci číst proměnnou PORT a nechat EXPOSE stejný jako runtime.port.",
    },
    prompt: {
      en: "Make the port consistent: EXPOSE and ENV PORT in the Dockerfile must equal runtime.port in platform.yaml. Prefer removing ENV PORT and letting the app read the PORT environment variable (default: runtime.port).",
      cs: "Sjednoť port: EXPOSE a ENV PORT v Dockerfile se musí rovnat runtime.port v platform.yaml. Nejlépe smaž ENV PORT a nech aplikaci číst proměnnou prostředí PORT (výchozí hodnota: runtime.port).",
    },
  },
  PC014: {
    title: { en: "The Dockerfile doesn't say which port the app uses", cs: "Dockerfile neuvádí, na kterém portu aplikace běží" },
    text: {
      en: "The last stage has no EXPOSE line. The app can still work, but the line documents the port and some tools rely on it.",
      cs: "Poslední stage nemá řádek EXPOSE. Aplikace může fungovat, ale řádek port dokumentuje a spoléhají na něj některé nástroje.",
    },
    fix: {
      en: "Add EXPOSE with the port from runtime.port (8080 unless you changed it) to the last stage.",
      cs: "Do poslední stage přidej EXPOSE s portem z runtime.port (8080, pokud jsi ho neměnil).",
    },
    prompt: {
      en: "Add an EXPOSE line with the runtime.port from platform.yaml to the final stage of the Dockerfile.",
      cs: "Do poslední stage Dockerfile přidej řádek EXPOSE s hodnotou runtime.port z platform.yaml.",
    },
  },
  PC020: {
    title: { en: "A secret is in the code", cs: "V kódu je tajná hodnota" },
    text: {
      en: "A password, key or token was found in a file of the repository. Everyone who can read the repository can use it, and it stays in the git history even after you delete the file.",
      cs: "V souboru repozitáře se našlo heslo, klíč nebo token. Může ho použít každý, kdo repozitář čte, a zůstává v historii gitu i po smazání souboru.",
    },
    fix: {
      en: "Remove it from the code and replace it with a new one: the old one counts as leaked. Add the new value in the app's Secrets tab and let the app read it from an environment variable.",
      cs: "Odstraň ji z kódu a nahraď ji novou, stará se považuje za vyzrazenou. Novou hodnotu přidej v záložce Tajné hodnoty u aplikace a nech aplikaci číst ji z proměnné prostředí.",
    },
    prompt: {
      en: "Remove the hard-coded secret from the file named in the check and read the value from an environment variable instead. Declare the secret in platform.yaml under secrets so the platform supplies it. Never print or copy the value anywhere. Tell me that the exposed secret must be replaced with a new one, because the old one is compromised.",
      cs: "Odstraň napevno zapsanou tajnou hodnotu ze souboru uvedeného u kontroly a čti ji z proměnné prostředí. Tajnou hodnotu uveď v platform.yaml v seznamu secrets, aby ji platforma dodala. Hodnotu nikam nevypisuj ani nekopíruj. Napiš mi, že se prozrazená hodnota musí nahradit novou, protože ta stará je vyzrazená.",
    },
    website: {
      title: {
        en: "A password, key or token is in the website's files",
        cs: "V souborech webu je heslo, klíč nebo token",
      },
      text: {
        en: "A password, key or token was found in a file of the website's repository. A website is public: anybody can read what it publishes, and the value stays in the git history even after you delete the file.",
        cs: "V souboru repozitáře webu se našlo heslo, klíč nebo token. Web je veřejný: co zveřejní, může si přečíst kdokoli, a hodnota zůstává v historii gitu i po smazání souboru.",
      },
      fix: {
        en: "Remove it from the file. Tell whoever owns the key that it counts as leaked and must be replaced. A page that needs a key to work needs an application, not a website.",
        cs: "Odstraň ji ze souboru. Dej vědět tomu, komu klíč patří, že se považuje za vyzrazený a musí se nahradit novým. Stránka, která ke své práci potřebuje klíč, patří do aplikace, ne na web.",
      },
      prompt: {
        en: "Remove the password, key or token from the file named in the check. A website has no server and no secret values, so don't move it anywhere else in the repository either. Never print or copy the value. Tell me in one plain sentence that the value counts as leaked and must be replaced by whoever owns it, and that a page that needs a key to work needs an application instead of a website.",
        cs: "Odstraň heslo, klíč nebo token ze souboru uvedeného u kontroly. Web nemá server ani tajné hodnoty, takže ho nepřesouvej ani nikam jinam v repozitáři. Hodnotu nikdy nevypisuj ani nekopíruj. Napiš mi jednou jednoduchou větou, že se hodnota považuje za vyzrazenou a ten, komu patří, ji musí nahradit, a že stránka, která ke své práci potřebuje klíč, patří do aplikace, ne na web.",
      },
    },
  },
  PC021: {
    title: { en: "A second scanner found a secret in the code", cs: "Druhý skener našel v kódu tajnou hodnotu" },
    text: {
      en: "The secret scanner gitleaks found a password, key or token in a file of the repository. Everyone who can read the repository can use it, and it stays in the git history even after you delete the file.",
      cs: "Skener tajných hodnot gitleaks našel v souboru repozitáře heslo, klíč nebo token. Může ho použít každý, kdo repozitář čte, a zůstává v historii gitu i po smazání souboru.",
    },
    fix: {
      en: "Remove it from the code and replace it with a new one: the old one counts as leaked. Add the new value in the app's Secrets tab and let the app read it from an environment variable.",
      cs: "Odstraň ji z kódu a nahraď ji novou, stará se považuje za vyzrazenou. Novou hodnotu přidej v záložce Tajné hodnoty u aplikace a nech aplikaci číst ji z proměnné prostředí.",
    },
    prompt: {
      en: "Remove the hard-coded secret from the file named in the check and read the value from an environment variable instead. Declare the secret in platform.yaml under secrets so the platform supplies it. Never print or copy the value anywhere. Tell me that the exposed secret must be replaced with a new one, because the old one is compromised.",
      cs: "Odstraň napevno zapsanou tajnou hodnotu ze souboru uvedeného u kontroly a čti ji z proměnné prostředí. Tajnou hodnotu uveď v platform.yaml v seznamu secrets, aby ji platforma dodala. Hodnotu nikam nevypisuj ani nekopíruj. Napiš mi, že se prozrazená hodnota musí nahradit novou, protože ta stará je vyzrazená.",
    },
    website: {
      title: {
        en: "A second scanner found a password, key or token in the website's files",
        cs: "Druhý skener našel v souborech webu heslo, klíč nebo token",
      },
      text: {
        en: "A password, key or token was found in a file of the website's repository. A website is public: anybody can read what it publishes, and the value stays in the git history even after you delete the file.",
        cs: "V souboru repozitáře webu se našlo heslo, klíč nebo token. Web je veřejný: co zveřejní, může si přečíst kdokoli, a hodnota zůstává v historii gitu i po smazání souboru.",
      },
      fix: {
        en: "Remove it from the file. Tell whoever owns the key that it counts as leaked and must be replaced. A page that needs a key to work needs an application, not a website.",
        cs: "Odstraň ji ze souboru. Dej vědět tomu, komu klíč patří, že se považuje za vyzrazený a musí se nahradit novým. Stránka, která ke své práci potřebuje klíč, patří do aplikace, ne na web.",
      },
      prompt: {
        en: "Remove the password, key or token from the file named in the check. A website has no server and no secret values, so don't move it anywhere else in the repository either. Never print or copy the value. Tell me in one plain sentence that the value counts as leaked and must be replaced by whoever owns it, and that a page that needs a key to work needs an application instead of a website.",
        cs: "Odstraň heslo, klíč nebo token ze souboru uvedeného u kontroly. Web nemá server ani tajné hodnoty, takže ho nepřesouvej ani nikam jinam v repozitáři. Hodnotu nikdy nevypisuj ani nekopíruj. Napiš mi jednou jednoduchou větou, že se hodnota považuje za vyzrazenou a ten, komu patří, ji musí nahradit, a že stránka, která ke své práci potřebuje klíč, patří do aplikace, ne na web.",
      },
    },
  },
  PC030: {
    title: { en: "An .env file is committed", cs: "V repozitáři je soubor .env" },
    text: {
      en: "Files like .env hold real settings and often passwords, so they must never be committed. The platform supplies settings and secrets to the app itself.",
      cs: "Soubory jako .env obsahují skutečná nastavení a často hesla, takže se nesmí commitovat. Nastavení a tajné hodnoty platforma aplikaci dodá sama.",
    },
    fix: {
      en: "Remove the file from git (git rm --cached) and add it to .gitignore. Keep only an example.env with made-up values. If it held a real secret, replace that secret: it counts as leaked.",
      cs: "Soubor odeber z gitu (git rm --cached) a přidej ho do .gitignore. Nech jen example.env s vymyšlenými hodnotami. Pokud obsahoval skutečnou tajnou hodnotu, nahraď ji: považuje se za vyzrazenou.",
    },
    prompt: {
      en: "Remove the committed env file from version control (git rm --cached) and add it to .gitignore. Create or refresh example.env (not .env.example) with placeholder values only. If the file held a real secret, tell me so it can be replaced.",
      cs: "Odeber commitnutý soubor s proměnnými prostředí z verzování (git rm --cached) a přidej ho do .gitignore. Vytvoř nebo aktualizuj example.env (ne .env.example) jen se zástupnými hodnotami. Pokud soubor obsahoval skutečnou tajnou hodnotu, napiš mi to, aby se mohla nahradit.",
    },
    website: {
      text: {
        en: "Files like .env hold real settings and often passwords. A website has no settings and no secret values, so such a file never belongs in its repository.",
        cs: "Soubory jako .env obsahují skutečná nastavení a často hesla. Web žádná nastavení ani tajné hodnoty nemá, takže takový soubor do jeho repozitáře nikdy nepatří.",
      },
      fix: {
        en: "Remove the file from git (git rm --cached) and keep .env in .gitignore. If it held a real password or key, tell whoever owns it that it must be replaced.",
        cs: "Soubor odeber z gitu (git rm --cached) a nech .env v .gitignore. Pokud obsahoval skutečné heslo nebo klíč, dej vědět tomu, komu patří, že se musí nahradit.",
      },
      prompt: {
        en: "Remove the committed env file from version control (git rm --cached) and make sure .gitignore lists .env*. A website needs no example.env. If the file held a real password or key, tell me so it can be replaced.",
        cs: "Odeber commitnutý soubor s proměnnými prostředí z verzování (git rm --cached) a zkontroluj, že .gitignore obsahuje .env*. Web žádný example.env nepotřebuje. Pokud soubor obsahoval skutečné heslo nebo klíč, napiš mi to, aby se mohlo nahradit.",
      },
    },
  },
  PC031: {
    title: { en: "Build output or installed packages are committed", cs: "V repozitáři je výstup sestavení nebo nainstalované balíčky" },
    text: {
      en: "A bin/, obj/ or node_modules/ folder is in the repository. The Docker build creates these folders itself, so in git they only make the repository big and slow.",
      cs: "V repozitáři je složka bin/, obj/ nebo node_modules/. Docker build je vytvoří sám, takže v gitu jen zvětšují repozitář a zpomalují ho.",
    },
    fix: {
      en: "Remove the folder from git (git rm -r --cached) and add it to .gitignore and .dockerignore.",
      cs: "Složku odeber z gitu (git rm -r --cached) a přidej ji do .gitignore a .dockerignore.",
    },
    prompt: {
      en: "Remove the folder named in the check from version control (git rm -r --cached) and add it to .gitignore and .dockerignore.",
      cs: "Odeber složku uvedenou u kontroly z verzování (git rm -r --cached) a přidej ji do .gitignore a .dockerignore.",
    },
    website: {
      title: {
        en: "Installed packages or build output are committed",
        cs: "V repozitáři jsou nainstalované balíčky nebo výstup sestavení",
      },
      text: {
        en: "A node_modules/, bin/ or obj/ folder is in the repository. A website publishes the ready files of public/ and builds nothing, so these folders only make the repository big and slow.",
        cs: "V repozitáři je složka node_modules/, bin/ nebo obj/. Web zveřejňuje hotové soubory ze složky public/ a nic nesestavuje, takže tyhle složky jen zvětšují repozitář a zpomalují ho.",
      },
      fix: {
        en: "Remove the folder from git (git rm -r --cached) and keep it in .gitignore.",
        cs: "Složku odeber z gitu (git rm -r --cached) a nech ji v .gitignore.",
      },
      prompt: {
        en: "Remove the folder named in the check from version control (git rm -r --cached) and make sure .gitignore lists it. A website publishes only the plain files of public/: copy any file a page needs there.",
        cs: "Odeber složku uvedenou u kontroly z verzování (git rm -r --cached) a zkontroluj, že ji .gitignore obsahuje. Web zveřejňuje jen obyčejné soubory ze složky public/: soubor, který stránka potřebuje, zkopíruj tam.",
      },
    },
  },
  PC032: {
    title: { en: "A file is too large", cs: "Soubor je příliš velký" },
    text: {
      en: "A file in the repository is larger than the allowed size. Large files slow down every clone and build, and rarely belong in git.",
      cs: "Soubor v repozitáři je větší, než je povoleno. Velké soubory zpomalují každý klon i sestavení a do gitu většinou nepatří.",
    },
    fix: {
      en: "Remove it from git. Fetch or generate it during the Docker build, or keep it in the app's file storage.",
      cs: "Odeber ho z gitu. Stáhni ho nebo vygeneruj při Docker buildu, případně ho ulož do úložiště souborů aplikace.",
    },
    prompt: {
      en: "Remove the large file named in the check from version control (git rm, and add it to .gitignore). Fetch or generate it during the Docker build, or keep it in the app's file storage instead.",
      cs: "Odeber velký soubor uvedený u kontroly z verzování (git rm a přidej ho do .gitignore). Stahuj ho nebo generuj při Docker buildu, případně ho ukládej do úložiště souborů aplikace.",
    },
    website: {
      title: {
        en: "A file is too large for a website",
        cs: "Soubor je na web příliš velký",
      },
      text: {
        en: "A file is larger than a website may publish: 50 MB per file, and 500 MB for the whole website. Large files make the repository slow and the pages slow to load.",
        cs: "Soubor je větší, než web smí zveřejnit: 50 MB na soubor a 500 MB za celý web. Velké soubory zpomalují repozitář i načítání stránek.",
      },
      fix: {
        en: "Make it smaller: an image as WebP or AVIF at the size the page shows it, a shorter or more compressed video, a long PDF split in parts.",
        cs: "Zmenši ho: obrázek jako WebP nebo AVIF ve velikosti, v jaké ho stránka ukazuje, video kratší nebo víc zkomprimované, dlouhé PDF rozdělené na části.",
      },
      prompt: {
        en: "The file named in the check is larger than 50 MB, the limit for one file of a website. Make it smaller (an image as WebP or AVIF at the size the page shows it, a shorter or more compressed video, a long PDF split in parts), or ask me whether it can go. Then run platform check.",
        cs: "Soubor uvedený u kontroly je větší než 50 MB, limit pro jeden soubor webu. Zmenši ho (obrázek jako WebP nebo AVIF ve velikosti, v jaké ho stránka ukazuje, video kratší nebo víc zkomprimované, dlouhé PDF rozdělené na části), nebo se mě zeptej, jestli může pryč. Pak spusť platform check.",
      },
    },
  },
  PC033: {
    title: { en: "A key or certificate file is committed", cs: "V repozitáři je soubor s klíčem nebo certifikátem" },
    text: {
      en: "A key or certificate store (.pfx, .p12, .jks, .key and similar) is in the repository. These files hold private keys that must stay secret.",
      cs: "V repozitáři je úložiště klíčů nebo certifikátů (.pfx, .p12, .jks, .key a podobné). Takové soubory obsahují soukromé klíče, které musí zůstat tajné.",
    },
    fix: {
      en: "Remove the file from the repository and its history, store the material in the app's secrets, and replace the key: it counts as leaked.",
      cs: "Soubor odstraň z repozitáře i z jeho historie, materiál ulož do tajných hodnot aplikace a klíč vyměň: považuje se za vyzrazený.",
    },
    prompt: {
      en: "Remove the key or certificate file named in the check from the repository (and from its history if it holds a private key). Load the material from the app's secrets through the secrets list in platform.yaml instead, and tell me the key must be replaced.",
      cs: "Odstraň soubor s klíčem nebo certifikátem uvedený u kontroly z repozitáře (a z jeho historie, pokud obsahuje soukromý klíč). Materiál místo toho načítej z tajných hodnot aplikace přes seznam secrets v platform.yaml a napiš mi, že se klíč musí vyměnit.",
    },
    website: {
      text: {
        en: "A key or certificate file (.pfx, .p12, .jks, .key and similar) is in the website's repository. Such files hold private keys, and a website needs none.",
        cs: "V repozitáři webu je soubor s klíčem nebo certifikátem (.pfx, .p12, .jks, .key a podobné). Takové soubory obsahují soukromé klíče a web žádný nepotřebuje.",
      },
      fix: {
        en: "Remove it from the repository and its history, and tell whoever owns the key that it counts as leaked and must be replaced.",
        cs: "Odstraň ho z repozitáře i z jeho historie a dej vědět tomu, komu klíč patří, že se považuje za vyzrazený a musí se vyměnit.",
      },
      prompt: {
        en: "Remove the key or certificate file named in the check from the repository (from its history too if it holds a private key: ask me before rewriting history). A website needs no key. Tell me in one plain sentence that the key must be replaced by whoever owns it.",
        cs: "Odstraň soubor s klíčem nebo certifikátem uvedený u kontroly z repozitáře (pokud obsahuje soukromý klíč, i z historie: než ji přepíšeš, zeptej se mě). Web žádný klíč nepotřebuje. Napiš mi jednou jednoduchou větou, že ten, komu klíč patří, ho musí vyměnit.",
      },
    },
  },
  PC040: {
    title: { en: "CHANGELOG.md wasn't updated", cs: "CHANGELOG.md se neaktualizoval" },
    text: {
      en: "The code changed but CHANGELOG.md didn't. The changelog is how owners, approvers and users learn what changed in a version.",
      cs: "Změnil se kód, ale CHANGELOG.md ne. Podle changelogu se vlastníci, schvalovatelé i uživatelé dozvědí, co se v dané verzi změnilo.",
    },
    fix: {
      en: "Add one or two plain lines under [Unreleased] that say what changes for the people using the app.",
      cs: "Pod [Unreleased] přidej jeden nebo dva jednoduché řádky o tom, co se mění pro lidi, kteří aplikaci používají.",
    },
    prompt: {
      en: "Summarise the changes in one or two plain-language lines under [Unreleased] in CHANGELOG.md: what changes for the people using the app, not implementation details.",
      cs: "Shrň změny v jednom nebo dvou jednoduchých řádcích pod [Unreleased] v CHANGELOG.md: co se mění pro lidi, kteří aplikaci používají, ne technické detaily.",
    },
    website: {
      text: {
        en: "Doesn't apply to a public website: its page in the portal lists every publish with its commit message, so a website has no CHANGELOG.md, and platform check doesn't look for one.",
        cs: "Na veřejný web se nevztahuje: jeho stránka v portálu ukazuje každé zveřejnění se zprávou commitu, takže web CHANGELOG.md nemá a platform check ho nehledá.",
      },
      fix: {
        en: "Nothing to do for a website.",
        cs: "U webu není co dělat.",
      },
      prompt: {
        en: "This check doesn't apply to a website: write a clear commit message instead, it is what the website's page in the portal shows.",
        cs: "Tahle kontrola se na web nevztahuje: místo toho napiš srozumitelnou zprávu commitu, tu ukazuje stránka webu v portálu.",
      },
    },
  },
  PC041: {
    title: { en: "README.md or CHANGELOG.md is missing", cs: "Chybí README.md nebo CHANGELOG.md" },
    text: {
      en: "Every app repository needs a README.md (what the app does, how to run it, who owns it) and a CHANGELOG.md. The next person, or the next AI agent, starts from them.",
      cs: "Každý repozitář aplikace potřebuje README.md (co aplikace dělá, jak ji spustit, kdo ji vlastní) a CHANGELOG.md. Od nich začíná další člověk nebo další AI agent.",
    },
    fix: {
      en: "Add the missing file. The starter template has both.",
      cs: "Přidej chybějící soubor. Startovací šablona obsahuje oba.",
    },
    prompt: {
      en: "Create the missing README.md (what the app does, how to run it locally, who owns it) or CHANGELOG.md (Keep a Changelog format with an [Unreleased] section) in the repository root.",
      cs: "V kořeni repozitáře vytvoř chybějící README.md (co aplikace dělá, jak ji spustit lokálně, kdo ji vlastní) nebo CHANGELOG.md (formát Keep a Changelog se sekcí [Unreleased]).",
    },
    website: {
      text: {
        en: "Doesn't apply to a public website: platform check doesn't look for its README.md or CHANGELOG.md. The starter's short README.md says what the website is for and who looks after it.",
        cs: "Na veřejný web se nevztahuje: platform check jeho README.md ani CHANGELOG.md nehledá. Krátké README.md ze startovací šablony říká, k čemu web je a kdo se o něj stará.",
      },
      fix: {
        en: "Nothing to do for a website.",
        cs: "U webu není co dělat.",
      },
      prompt: {
        en: "This check doesn't apply to a website. Keep README.md short and current: what the website is for and who looks after it.",
        cs: "Tahle kontrola se na web nevztahuje. Udržuj README.md krátké a aktuální: k čemu web je a kdo se o něj stará.",
      },
    },
  },
  PC050: {
    title: { en: "An AI skill file is invalid", cs: "Soubor se skillem pro AI je neplatný" },
    text: {
      en: "A SKILL.md under .agents/skills/ is missing or has an invalid header: its name must equal the folder name and it needs a description. AI agents can't load such a skill.",
      cs: "Soubor SKILL.md v .agents/skills/ chybí nebo má neplatnou hlavičku: jeho name se musí rovnat názvu složky a musí mít description. AI agenti takový skill nenačtou.",
    },
    fix: {
      en: "Fix the header of that SKILL.md (name = folder name, lowercase letters, digits and single hyphens; a description of 1 to 1024 characters), then run `platform sync-agent-files`.",
      cs: "Oprav hlavičku toho SKILL.md (name = název složky, malá písmena, číslice a jednotlivé pomlčky; description o 1 až 1024 znacích) a spusť `platform sync-agent-files`.",
    },
    prompt: {
      en: "Fix the frontmatter of the SKILL.md named in the check: name must equal the folder name (lowercase letters, digits and single hyphens) and description must be 1 to 1024 characters. Then run `platform sync-agent-files`.",
      cs: "Oprav frontmatter v SKILL.md uvedeném u kontroly: name se musí rovnat názvu složky (malá písmena, číslice a jednotlivé pomlčky) a description musí mít 1 až 1024 znaků. Potom spusť `platform sync-agent-files`.",
    },
  },
  PC051: {
    title: { en: "The copy of the AI skills is out of date", cs: "Kopie skillů pro AI je zastaralá" },
    text: {
      en: ".claude/skills/ must be an exact copy of .agents/skills/. They differ, so different AI tools would follow different instructions.",
      cs: ".claude/skills/ musí být přesná kopie .agents/skills/. Liší se, takže by různé AI nástroje řídily různé pokyny.",
    },
    fix: {
      en: "Edit skills only in .agents/skills/ and run `platform sync-agent-files` to refresh the copy.",
      cs: "Skilly upravuj jen v .agents/skills/ a kopii obnov příkazem `platform sync-agent-files`.",
    },
    prompt: {
      en: "Make sure the intended change is in .agents/skills/, then run `platform sync-agent-files` to regenerate .claude/skills/. Never edit the .claude/skills copy by hand.",
      cs: "Ověř, že zamýšlená změna je v .agents/skills/, a potom spusť `platform sync-agent-files`, které přegeneruje .claude/skills/. Kopii v .claude/skills nikdy neupravuj ručně.",
    },
  },
  PC052: {
    title: { en: "CLAUDE.md doesn't import AGENTS.md", cs: "CLAUDE.md nenačítá AGENTS.md" },
    text: {
      en: "CLAUDE.md must start with the line @AGENTS.md, so Claude reads the same instructions as every other AI tool.",
      cs: "CLAUDE.md musí začínat řádkem @AGENTS.md, aby Claude četl stejné pokyny jako všechny ostatní AI nástroje.",
    },
    fix: {
      en: "Run `platform sync-agent-files` to repair it.",
      cs: "Spusť `platform sync-agent-files`, soubor se opraví.",
    },
    prompt: {
      en: "CLAUDE.md must start with the line @AGENTS.md and only import it. Run `platform sync-agent-files` to repair it.",
      cs: "CLAUDE.md musí začínat řádkem @AGENTS.md a jen ho načítat. Oprav ho příkazem `platform sync-agent-files`.",
    },
  },
  PC053: {
    title: { en: "AGENTS.md is missing or too long", cs: "AGENTS.md chybí nebo je příliš dlouhý" },
    text: {
      en: "AGENTS.md is the one set of instructions every AI tool reads. It's missing, or at 32 KiB or more it's too long to be read reliably.",
      cs: "AGENTS.md je jedna sada pokynů, kterou čte každý AI nástroj. Chybí, nebo je s 32 KiB a víc příliš dlouhý na to, aby se četl spolehlivě.",
    },
    fix: {
      en: "Restore it from the starter template. If it's too long, move detailed procedures into skills in .agents/skills/ and keep AGENTS.md short.",
      cs: "Obnov ho ze startovací šablony. Pokud je moc dlouhý, přesuň podrobné postupy do skillů v .agents/skills/ a AGENTS.md nech krátký.",
    },
    prompt: {
      en: "AGENTS.md is missing or 32 KiB or larger. Restore it from the app template, or move detailed procedures into skills in .agents/skills/<name>/SKILL.md and keep AGENTS.md short. Then run `platform sync-agent-files`.",
      cs: "AGENTS.md chybí nebo má 32 KiB a víc. Obnov ho ze šablony aplikace, nebo přesuň podrobné postupy do skillů v .agents/skills/<name>/SKILL.md a AGENTS.md nech krátký. Potom spusť `platform sync-agent-files`.",
    },
  },
  PC054: {
    title: { en: "A symbolic link in the AI agent files", cs: "V souborech pro AI agenty je symbolický odkaz" },
    text: {
      en: "Symbolic links in agent files don't survive every checkout (Windows in particular) and can point outside the repository, so they aren't allowed.",
      cs: "Symbolické odkazy v souborech pro agenty nepřežijí každý checkout (hlavně na Windows) a mohou ukazovat mimo repozitář, proto nejsou povolené.",
    },
    fix: {
      en: "Replace each link with a real file or folder copy, then run `platform sync-agent-files`.",
      cs: "Každý odkaz nahraď skutečnou kopií souboru nebo složky a spusť `platform sync-agent-files`.",
    },
    prompt: {
      en: "Replace the symbolic link named in the check with a real file or folder copy (no symlinks in agent files), then run `platform sync-agent-files`.",
      cs: "Nahraď symbolický odkaz uvedený u kontroly skutečnou kopií souboru nebo složky (v souborech pro agenty nejsou odkazy povolené) a spusť `platform sync-agent-files`.",
    },
  },
  PC055: {
    title: { en: "A helper file for AI tools is missing or wrong", cs: "Pomocný soubor pro AI nástroje chybí nebo je špatně" },
    text: {
      en: "One of the small generated files (.gemini/settings.json, .claude/settings.json, .gitattributes or the Copilot pointer) is missing or has the wrong content. Some AI tools may then miss the platform's instructions.",
      cs: "Jeden z malých generovaných souborů (.gemini/settings.json, .claude/settings.json, .gitattributes nebo odkaz pro Copilota) chybí nebo má špatný obsah. Některé AI nástroje pak nemusí najít pokyny platformy.",
    },
    fix: {
      en: "Run `platform sync-agent-files` to create or repair it.",
      cs: "Spusť `platform sync-agent-files`, soubor se vytvoří nebo opraví.",
    },
    prompt: {
      en: "Run `platform sync-agent-files` to create or repair the helper file named in the check.",
      cs: "Spusť `platform sync-agent-files`, které vytvoří nebo opraví pomocný soubor uvedený u kontroly.",
    },
  },
  PC056: {
    title: { en: "The Copilot instructions file is too long", cs: "Soubor s pokyny pro Copilota je příliš dlouhý" },
    text: {
      en: ".github/copilot-instructions.md should be a short pointer to AGENTS.md. A long one means the rules live in two places and drift apart.",
      cs: ".github/copilot-instructions.md má být krátký odkaz na AGENTS.md. Dlouhý soubor znamená, že pravidla žijí na dvou místech a rozcházejí se.",
    },
    fix: {
      en: "Shorten it to a pointer and move any rules into AGENTS.md or a skill.",
      cs: "Zkrať ho na odkaz a pravidla přesuň do AGENTS.md nebo do skillu.",
    },
    prompt: {
      en: "Reduce .github/copilot-instructions.md to a short pointer to AGENTS.md and move any rules it holds into AGENTS.md or a skill.",
      cs: "Zkrať .github/copilot-instructions.md na krátký odkaz na AGENTS.md a pravidla, která obsahuje, přesuň do AGENTS.md nebo do skillu.",
    },
  },
  PC057: {
    title: { en: "The agent files are out of date", cs: "Soubory pro AI agenta jsou zastaralé" },
    text: {
      en: "The platform has improved the instructions and skills for AI agents (AGENTS.md, the skills in .agents/skills, the tool settings), or the dev container's script that installs the platform CLI (.devcontainer/install-platform-cli.sh), since this repository got its copy. The platform never pushes them into the repository: the repository takes them when you update it, so your agent works with the old rules until then.",
      cs: "Platforma od doby, kdy repozitář dostal svou kopii, vylepšila pokyny a skills pro AI agenty (AGENTS.md, skills v .agents/skills, nastavení nástrojů) nebo skript dev containeru, který instaluje CLI platformy (.devcontainer/install-platform-cli.sh). Do repozitáře je sama nikdy nepushuje: repozitář si je vezme, až ho aktualizuješ, takže do té doby tvůj agent pracuje podle starých pravidel.",
    },
    fix: {
      en: "Run `platform agent-files update`, look at the diff and commit it. Your notes in the app-specific section of AGENTS.md stay.",
      cs: "Spusť `platform agent-files update`, prohlédni si změny a commitni je. Tvoje poznámky v sekci pro konkrétní aplikaci v AGENTS.md zůstanou.",
    },
    prompt: {
      en: "Run `platform agent-files update` to take the platform's current agent files. Show me what changed (git diff), run `platform check`, and commit the update with my OK. Don't change the app's code for it.",
      cs: "Spusť `platform agent-files update` a vezmi si aktuální soubory pro AI agenta od platformy. Ukaž mi, co se změnilo (git diff), spusť `platform check` a s mým souhlasem aktualizaci commitni. Kód aplikace kvůli tomu neměň.",
    },
    website: {
      text: {
        en: "The platform has improved the instructions for AI agents (AGENTS.md, the website's skills, the tool settings), or the dev container's script that installs the platform CLI (.devcontainer/install-platform-cli.sh), since this website's repository got its copy. Your agent works with the old rules until you update them; nothing stops a publish.",
        cs: "Platforma od doby, kdy repozitář webu dostal svou kopii, vylepšila pokyny pro AI agenty (AGENTS.md, skills webu, nastavení nástrojů) nebo skript dev containeru, který instaluje CLI platformy (.devcontainer/install-platform-cli.sh). Do té doby, než je aktualizuješ, tvůj agent pracuje podle starých pravidel; zveřejnění to nezastaví.",
      },
      prompt: {
        en: "Run `platform agent-files update` to take the platform's current agent files. Show me what changed (git diff), run `platform check`, and commit the update with my OK. Don't change the website's pages for it.",
        cs: "Spusť `platform agent-files update` a vezmi si aktuální soubory pro AI agenta od platformy. Ukaž mi, co se změnilo (git diff), spusť `platform check` a s mým souhlasem aktualizaci commitni. Stránky webu kvůli tomu neměň.",
      },
    },
  },
  PC058: {
    title: { en: "The platform's delivery file was changed or is missing", cs: "Soubor platformy pro nasazení se změnil nebo chybí" },
    text: {
      en: "On a platform on GitHub, a push starts the delivery through one file in the repository, .github/workflows/saf-delivery.yml, which the platform wrote. It was changed, renamed or deleted. GitHub refuses a push that changes it, and a changed copy wouldn't be allowed to deploy.",
      cs: "Na platformě na GitHubu spouští nasazení po pushi jeden soubor v repozitáři, .github/workflows/saf-delivery.yml, který napsala platforma. Někdo ho změnil, přejmenoval nebo smazal. GitHub push, který ho mění, odmítne, a změněná kopie by nesměla nasazovat.",
    },
    fix: {
      en: "Restore the file from the default branch with `git checkout origin/main -- .github/workflows/saf-delivery.yml` (your default branch instead of main, if it has another name) and commit it. Never edit, rename or delete it.",
      cs: "Obnov soubor z výchozí větve příkazem `git checkout origin/main -- .github/workflows/saf-delivery.yml` (místo main název tvé výchozí větve, pokud se jmenuje jinak) a commitni ho. Nikdy ho neupravuj, nepřejmenovávej ani nemaž.",
    },
    prompt: {
      en: ".github/workflows/saf-delivery.yml is the platform's file. Don't edit, rename, move or delete it, and don't write one yourself. Run `git fetch origin`, restore it from the default branch with `git checkout origin/main -- .github/workflows/saf-delivery.yml` (the default branch's name instead of main, if it has another), and commit the restored file with my OK.",
      cs: ".github/workflows/saf-delivery.yml je soubor platformy. Neupravuj ho, nepřejmenovávej, nepřesouvej ani nemaž a nepiš ho sám. Spusť `git fetch origin`, obnov ho z výchozí větve příkazem `git checkout origin/main -- .github/workflows/saf-delivery.yml` (místo main název výchozí větve, pokud se jmenuje jinak) a s mým souhlasem obnovený soubor commitni.",
    },
    website: {
      text: {
        en: "On a platform on GitHub, a push publishes the website through one file in its repository, .github/workflows/saf-delivery.yml, which the platform wrote. It was changed, renamed or deleted. GitHub refuses a push that changes it, so nothing of that push is published; the check itself only warns.",
        cs: "Na platformě na GitHubu zveřejňuje web po pushi jeden soubor v jeho repozitáři, .github/workflows/saf-delivery.yml, který napsala platforma. Někdo ho změnil, přejmenoval nebo smazal. GitHub push, který ho mění, odmítne, takže se z něj nic nezveřejní; samotná kontrola jen varuje.",
      },
    },
  },
  PC060: {
    title: { en: "The container test couldn't run", cs: "Test kontejneru se nemohl spustit" },
    text: {
      en: "The check that builds and starts your app needs Docker, and Docker wasn't available where the checks ran. The pipeline treats a skipped test as failed.",
      cs: "Kontrola, která aplikaci sestaví a spustí, potřebuje Docker, a ten tam, kde kontroly běžely, nebyl. Pipeline bere přeskočený test jako selhání.",
    },
    fix: {
      en: "On your computer, start Docker and run `platform check` again. If it happened in the pipeline, tell the platform team: your code isn't the cause.",
      cs: "U sebe spusť Docker a znovu `platform check`. Pokud se to stalo v pipeline, dej vědět platform týmu: příčina není v tvém kódu.",
    },
    prompt: {
      en: "The container test of `platform check` could not run because Docker isn't available. Start Docker and run `platform check` again. Don't change the code for this.",
      cs: "Test kontejneru v `platform check` se nemohl spustit, protože není dostupný Docker. Spusť Docker a znovu `platform check`. Kvůli tomu neměň kód.",
    },
  },
  PC061: {
    title: { en: "The Docker build failed", cs: "Docker build selhal" },
    text: {
      en: "Building the image from your Dockerfile failed, so there is nothing to start or deploy.",
      cs: "Sestavení image z tvého Dockerfile selhalo, takže není co spustit ani nasadit.",
    },
    fix: {
      en: "Run `docker build .` on your computer, read the error at the end of its output and fix it. Keep the Dockerfile rules: a pinned base image and a non-root user.",
      cs: "U sebe spusť `docker build .`, přečti chybu na konci výstupu a oprav ji. Dodrž pravidla pro Dockerfile: zafixovaný základní image a neprivilegovaný uživatel.",
    },
    prompt: {
      en: "`docker build` fails for this repository. Run it locally, read the error and fix the cause without weakening the Dockerfile rules (pinned base image, non-root USER).",
      cs: "`docker build` v tomto repozitáři selhává. Spusť ho lokálně, přečti chybu a oprav příčinu, aniž bys oslabil pravidla pro Dockerfile (zafixovaný základní image, USER bez práv roota).",
    },
  },
  PC062: {
    title: { en: "The app doesn't answer its health check", cs: "Aplikace neodpovídá na kontrolu zdraví" },
    text: {
      en: "The platform starts the container with only the PORT variable set and asks the liveness path (/healthz unless you chose another) for a 200 answer. The app didn't answer in time, so the platform can't tell it's alive.",
      cs: "Platforma spustí kontejner jen s proměnnou PORT a na adrese kontroly života (/healthz, pokud sis nezvolil jinou) čeká odpověď 200. Aplikace včas neodpověděla, takže platforma nepozná, že žije.",
    },
    fix: {
      en: "Make the app start without a database or secrets, listen on 0.0.0.0 and the PORT, and answer 200 on the liveness path.",
      cs: "Uprav aplikaci tak, aby naběhla i bez databáze a tajných hodnot, poslouchala na 0.0.0.0 a na portu z PORT a na adrese kontroly života vracela 200.",
    },
    prompt: {
      en: "The container doesn't answer the liveness path with 200 in time when it runs with only PORT set. Add or fix the health endpoint (runtime.health.liveness in platform.yaml, /healthz by default), make the app listen on 0.0.0.0:$PORT and start without a database or secrets.",
      cs: "Kontejner spuštěný jen s PORT včas neodpoví na adrese kontroly života kódem 200. Přidej nebo oprav health endpoint (runtime.health.liveness v platform.yaml, výchozí /healthz), nech aplikaci poslouchat na 0.0.0.0:$PORT a startovat bez databáze a tajných hodnot.",
    },
  },
  PC063: {
    title: { en: "The app doesn't say when it is ready", cs: "Aplikace neoznámí, kdy je připravená" },
    text: {
      en: "The readiness path (runtime.health.readiness) didn't answer 200. The platform sends traffic to a new version only once that path says it's ready. A 503 while the app waits for a database the test doesn't provide is only a warning.",
      cs: "Adresa připravenosti (runtime.health.readiness) neodpověděla 200. Platforma posílá provoz na novou verzi, až když tato adresa hlásí, že je připravená. Odpověď 503, když aplikace čeká na databázi, kterou test nemá, je jen upozornění.",
    },
    fix: {
      en: "Add or fix the readiness endpoint so it returns 200 once the app can serve requests, and set runtime.health.readiness if you use another path.",
      cs: "Přidej nebo oprav adresu připravenosti tak, aby vracela 200, jakmile aplikace umí obsluhovat požadavky, a pokud používáš jinou cestu, nastav runtime.health.readiness.",
    },
    prompt: {
      en: "Add or fix a readiness endpoint that returns HTTP 200 once the app can serve requests (set runtime.health.readiness in platform.yaml if you use another path). If it returns 503 only because it waits for a database, storage or secrets that the platform provides, leave it as it is.",
      cs: "Přidej nebo oprav endpoint připravenosti, který vrací HTTP 200, jakmile aplikace umí obsluhovat požadavky (pokud používáš jinou cestu, nastav runtime.health.readiness v platform.yaml). Pokud vrací 503 jen proto, že čeká na databázi, úložiště nebo tajné hodnoty, které dodá platforma, nech to tak.",
    },
  },
  PC064: {
    title: { en: "The running container is root", cs: "Běžící kontejner je root" },
    text: {
      en: "The container actually runs as the root user (uid 0), whatever the Dockerfile suggests. The platform doesn't run apps with those rights.",
      cs: "Kontejner skutečně běží jako uživatel root (uid 0), ať Dockerfile naznačuje cokoli. Platforma s takovými právy aplikace nespouští.",
    },
    fix: {
      en: "Add a non-root USER to the last stage of the Dockerfile and make sure that user can read the app files.",
      cs: "Do poslední stage Dockerfile přidej USER bez práv roota a ověř, že smí číst soubory aplikace.",
    },
    prompt: {
      en: "The running container is uid 0. Add a non-root USER to the final Dockerfile stage and make sure the app files are readable by it.",
      cs: "Běžící kontejner má uid 0. Přidej do poslední stage Dockerfile USER bez práv roota a ověř, že soubory aplikace smí číst.",
    },
  },
  PC065: {
    title: { en: "The container stopped right after it started", cs: "Kontejner se po spuštění hned zastavil" },
    text: {
      en: "The app exited before it became healthy. Usually it needs a setting, a secret or a database that the test doesn't provide, and gives up instead of starting without it.",
      cs: "Aplikace skončila dřív, než byla zdravá. Obvykle potřebuje nastavení, tajnou hodnotu nebo databázi, které test nemá, a místo aby naběhla bez nich, to vzdá.",
    },
    fix: {
      en: "Run the container locally with only PORT set, read its log, and make the app start anyway: read settings from environment variables and cope with a missing database.",
      cs: "Spusť kontejner u sebe jen s PORT, přečti si jeho log a uprav aplikaci, aby naběhla i tak: nastavení čti z proměnných prostředí a počítej s tím, že databáze chybí.",
    },
    prompt: {
      en: "The container exits at startup when it runs with only PORT set. Run it that way locally, read the log and make the app start without secrets or a database (read config from environment variables), listening on $PORT.",
      cs: "Kontejner spuštěný jen s PORT při startu skončí. Spusť ho takhle lokálně, přečti log a uprav aplikaci, aby naběhla bez tajných hodnot a databáze (konfiguraci čti z proměnných prostředí) a poslouchala na $PORT.",
    },
  },
  PC066: {
    title: { en: "The app's roles aren't enforced by default", cs: "Role aplikace se automaticky nehlídají" },
    text: {
      en: "The app has sign-in, but the platform's default access policy, or the test that checks it, is missing. Without it, any signed-in user may do what a route doesn't forbid explicitly: a Reader could change data.",
      cs: "Aplikace má přihlášení, ale chybí výchozí pravidla přístupu platformy nebo test, který je kontroluje. Bez nich smí každý přihlášený uživatel všechno, co cesta výslovně nezakáže: i Reader by mohl měnit data.",
    },
    fix: {
      en: "Ask your AI agent to add the default access policy and its contract test (skill auth-entra): reading needs the level read, changing data write, the settings admin.",
      cs: "Požádej AI agenta, ať doplní výchozí pravidla přístupu a jejich test (skill auth-entra): čtení potřebuje úroveň read, změny dat write, nastavení admin.",
    },
    prompt: {
      en: "Load the skill auth-entra and add the platform's default access policy (deny by default on every /api route; GET needs level read, POST/PUT/PATCH/DELETE write, /api/admin/** and /api/settings/** admin; levels from .platform/roles.json; exceptions only on their route), marked with saf:access-policy, and its contract test marked with saf:access-contract-test. Run the tests and platform check.",
      cs: "Načti skill auth-entra a doplň výchozí pravidla přístupu platformy (na každé cestě /api je vše zakázané, co není povolené; GET potřebuje úroveň read, POST/PUT/PATCH/DELETE write, /api/admin/** a /api/settings/** admin; úrovně z .platform/roles.json; výjimky jen u své cesty) s označením saf:access-policy a jejich test s označením saf:access-contract-test. Spusť testy a platform check.",
    },
  },
  PC067: {
    title: { en: "A role can't do anything yet", cs: "Role zatím nic nesmí" },
    text: {
      en: "A role of the app has no level (see, change data, manage the app), so the app gives the people with it no access.",
      cs: "Role aplikace nemá úroveň (vidí, mění data, spravuje aplikaci), takže lidé s touto rolí v aplikaci nemají žádný přístup.",
    },
    fix: {
      en: "Set the role's level on the app's Access tab in the portal, then update the agent files (platform agent-files update).",
      cs: "Nastav úroveň role na záložce Přístup v portálu a pak aktualizuj soubory pro agenta (platform agent-files update).",
    },
    prompt: {
      en: "A role in .platform/roles.json has no level. Tell the user to set its level on the app's Access tab in the portal, then run platform agent-files update and commit the result. Don't edit .platform/roles.json by hand.",
      cs: "Role v .platform/roles.json nemá úroveň. Řekni uživateli, ať ji nastaví na záložce Přístup v portálu, pak spusť platform agent-files update a výsledek commitni. .platform/roles.json neupravuj ručně.",
    },
  },
  PC068: {
    title: { en: "The app doesn't show who is signed in", cs: "Aplikace neukazuje, kdo je přihlášený" },
    text: {
      en: "Every app with sign-in shows the signed-in user, their roles, Sign out and Sign in as another user. This one has no sign-out link.",
      cs: "Každá aplikace s přihlášením ukazuje přihlášeného uživatele, jeho role, odhlášení a přihlášení jiného uživatele. Tahle nemá odkaz na odhlášení.",
    },
    fix: {
      en: "Ask your AI agent to add the user menu (skill ui-and-brand).",
      cs: "Požádej AI agenta, ať doplní nabídku uživatele (skill ui-and-brand).",
    },
    prompt: {
      en: "Load the skill ui-and-brand and add the user menu: the signed-in user's name and email (from /api/me), their roles with what each may do, Sign out (/.auth/logout?post_logout_redirect_uri=/) and Sign in as another user (/.auth/login/aad?prompt=select_account&post_login_redirect_uri=/).",
      cs: "Načti skill ui-and-brand a doplň nabídku uživatele: jméno a e-mail přihlášeného uživatele (z /api/me), jeho role s tím, co smí, odhlášení (/.auth/logout?post_logout_redirect_uri=/) a přihlášení jiného uživatele (/.auth/login/aad?prompt=select_account&post_login_redirect_uri=/).",
    },
  },
  PC070: {
    title: { en: "The website's folder public/ is missing", cs: "Chybí složka webu public/" },
    text: {
      en: "A public website publishes the ready files of one folder of its repository, public/, as they are. That folder doesn't exist, so there is nothing to publish.",
      cs: "Veřejný web zveřejňuje hotové soubory jedné složky svého repozitáře, public/, tak jak jsou. Ta složka neexistuje, takže není co zveřejnit.",
    },
    fix: {
      en: "Put the website's pages, styles, scripts and images into public/, with index.html and 404.html at its top.",
      cs: "Dej stránky, styly, skripty a obrázky webu do složky public/, s index.html a 404.html přímo v ní.",
    },
    prompt: {
      en: "The website's folder public/ is missing. Find the website's pages in the repository and move them into public/ (index.html and 404.html at its top, then css/, js/, images/ as the pages use them). Only public/ is published, never the repository's own files.",
      cs: "Chybí složka webu public/. Najdi stránky webu v repozitáři a přesuň je do public/ (index.html a 404.html přímo v ní, pak css/, js/, images/ podle toho, co stránky používají). Zveřejňuje se jen public/, nikdy vlastní soubory repozitáře.",
    },
  },
  PC071: {
    title: { en: "The website has no start page or no 'page not found' page", cs: "Web nemá úvodní stránku nebo stránku „nenalezeno“" },
    text: {
      en: "Every website needs index.html, the start page, and 404.html, the page shown for an address the website doesn't have, at the top of public/. One of them is missing.",
      cs: "Každý web potřebuje přímo ve složce public/ index.html, úvodní stránku, a 404.html, stránku pro adresu, kterou web nemá. Jedna z nich chybí.",
    },
    fix: {
      en: "Ask your AI agent to add the missing page in the website's look.",
      cs: "Požádej AI agenta, ať chybějící stránku doplní ve vzhledu webu.",
    },
    prompt: {
      en: "Load the skill website-content and add the missing index.html or 404.html at the top of public/, in the look of the other pages. The 404 page uses root-relative links (/css/site.css, /) and links back to the start page.",
      cs: "Načti skill website-content a doplň chybějící index.html nebo 404.html přímo do složky public/, ve vzhledu ostatních stránek. Stránka 404 používá odkazy od kořene (/css/site.css, /) a vede zpět na úvodní stránku.",
    },
  },
  PC072: {
    title: { en: "A file may not go on the public website", cs: "Soubor nesmí na veřejný web" },
    text: {
      en: "Everything in public/ can be read by anyone on the internet. Only web files meant for the public are published: pages, styles, scripts, images, fonts, PDFs, videos. Hidden files (often holding secrets), data files, keys and archives are refused, file names must be plain addresses without spaces, links aren't followed, and a website has at most 10,000 files and 500 MB.",
      cs: "Všechno ve složce public/ si může přečíst kdokoli na internetu. Zveřejňují se jen webové soubory určené pro veřejnost: stránky, styly, skripty, obrázky, písma, PDF, videa. Skryté soubory (často s tajnými hodnotami), datové soubory, klíče a archivy se odmítnou, názvy souborů musí být obyčejné adresy bez mezer, odkazy na jiné soubory se nesledují a web má nejvýš 10 000 souborů a 500 MB.",
    },
    fix: {
      en: "If the file is meant for the public, rename or convert it; if it isn't, take it out of public/.",
      cs: "Když je soubor pro veřejnost, přejmenuj ho nebo převeď; když není, vyndej ho ze složky public/.",
    },
    prompt: {
      en: "Load the skill website-content. For each file the check names: if it is meant for the public, give it a plain name (letters, digits, - _ .) and a web file type (for example a PDF or an image instead of a spreadsheet); if it isn't, remove it from public/ and never publish it. Ask the user when unsure whether something is public.",
      cs: "Načti skill website-content. U každého souboru z kontroly: když je pro veřejnost, dej mu obyčejný název (písmena, číslice, - _ .) a webový typ souboru (třeba PDF nebo obrázek místo tabulky); když není, odstraň ho ze složky public/ a nikdy ho nezveřejňuj. Když nevíš, jestli je něco veřejné, zeptej se.",
    },
  },
  PC074: {
    title: { en: "platform.yaml still says how to build the website", cs: "platform.yaml ještě říká, jak web sestavit" },
    text: {
      en: "A website publishes the ready files of public/ as they are: the platform builds nothing. platform.yaml still names website.build or website.output. With build none and the folder public they change nothing and only need tidying up; a build with npm or another folder can't be published.",
      cs: "Web zveřejňuje hotové soubory ze složky public/ tak, jak jsou: platforma nic nesestavuje. platform.yaml ještě uvádí website.build nebo website.output. Když je tam build none a složka public, nic nemění a stačí je uklidit; sestavení přes npm nebo jiná složka zveřejnit nejde.",
    },
    fix: {
      en: "Remove the website block from platform.yaml. If the pages were built with npm, put the ready files into public/.",
      cs: "Odstraň z platform.yaml blok website. Pokud se stránky sestavovaly přes npm, dej hotové soubory do složky public/.",
    },
    prompt: {
      en: "Remove the website: block (website.build and website.output) from platform.yaml: a website publishes the plain files of public/ as they are, and the platform builds nothing. If the website was built with npm or Vite, put the ready pages, styles, scripts and images into public/ (index.html and 404.html at its top); remove the build setup (package.json, package-lock.json, vite.config.js) only with my OK.",
      cs: "Odstraň z platform.yaml blok website: (website.build a website.output): web zveřejňuje obyčejné soubory ze složky public/ tak, jak jsou, a platforma nic nesestavuje. Pokud se web sestavoval přes npm nebo Vite, dej hotové stránky, styly, skripty a obrázky do public/ (index.html a 404.html přímo v ní); nastavení sestavení (package.json, package-lock.json, vite.config.js) odstraň jen s mým souhlasem.",
    },
  },
};

export const PIPELINE_EXPLANATIONS: Readonly<Record<PipelineCheckId, CheckExplanation>> = {
  "scan-gate": {
    title: { en: "Vulnerabilities stop the release to production", cs: "Zranitelnosti zastavují nasazení do produkce" },
    text: {
      en: "The image contains vulnerabilities that are too serious to run in production. The release is held back until they're fixed, and the version that ran before keeps running.",
      cs: "Image obsahuje zranitelnosti, které jsou na produkci příliš závažné. Nasazení se zastaví, dokud se neopraví, a dosavadní verze dál běží.",
    },
    fix: {
      en: "Update the base image and the packages named in the results to the fixed versions and push. The new build is checked again.",
      cs: "Aktualizuj základní image a balíčky uvedené ve výsledcích na opravené verze a pushni. Nová verze se zkontroluje znovu.",
    },
    prompt: {
      en: "The production scan gate rejected the image: it contains vulnerabilities that have to be fixed before production. Update the base image in the Dockerfile and the dependencies to the fixed versions, then rebuild.",
      cs: "Kontrola zranitelností před produkcí image odmítla: obsahuje zranitelnosti, které se musí opravit před nasazením do produkce. Aktualizuj základní image v Dockerfile a závislosti na opravené verze a znovu sestav.",
    },
  },
  deployment: {
    title: { en: "The deployment didn't finish", cs: "Nasazení se nedokončilo" },
    text: {
      en: "The version was built and checked, but its deployment to the environment or the smoke test after it failed: it didn't start there or didn't answer its health check. The version that ran before keeps running.",
      cs: "Verze se sestavila a prošla kontrolami, ale její nasazení do prostředí nebo smoke test po něm selhal: v prostředí nenaběhla nebo neodpověděla na kontrolu zdraví. Dosavadní verze dál běží.",
    },
    fix: {
      en: "Open the app's Logs tab to see what the new version printed at startup. Typical causes are a missing environment variable or secret, a database that can't be reached and a port mismatch. Fix it and push again.",
      cs: "V záložce Logy u aplikace uvidíš, co nová verze při startu vypsala. Typické příčiny jsou chybějící proměnná nebo tajná hodnota, nedostupná databáze a nesedící port. Oprav to a pushni znovu.",
    },
    prompt: {
      en: "The deployment failed after the build and the checks passed: the new version didn't start in the environment or didn't answer its health check. Find the cause (a missing environment variable or secret, an unreachable database, a port mismatch) from the app's logs and the run, and fix it in the repository. The app must start with the variables the platform injects and answer on the liveness path.",
      cs: "Nasazení selhalo poté, co sestavení i kontroly prošly: nová verze v prostředí nenaběhla nebo neodpověděla na kontrolu zdraví. Příčinu (chybějící proměnná prostředí nebo tajná hodnota, nedostupná databáze, nesedící port) najdi v logu aplikace a v běhu a oprav ji v repozitáři. Aplikace musí naběhnout s proměnnými, které platforma dodá, a odpovídat na adrese kontroly života.",
    },
  },
  "capacity-reservation": {
    title: { en: "The app asks for more capacity than it has reserved", cs: "Aplikace chce víc výkonu, než má rezervováno" },
    text: {
      en: "Every app has a capacity reservation in each environment: the largest container size and the most copies (replicas) it may run. The platform keeps that much free for it and promises the rest to other apps. platform.yaml sets a larger size or more replicas than the reservation, so the app could take capacity other apps were promised. New checks warn first: until the date in the message this is a warning, from then on the release stops.",
      cs: "Každá aplikace má v každém prostředí rezervovaný výkon: největší velikost kontejneru a nejvíc kopií (replik), které smí běžet. Platforma jí tolik drží volné a zbytek slibuje ostatním aplikacím. platform.yaml nastavuje větší velikost nebo víc replik, než je rezervace, takže by aplikace mohla vzít výkon slíbený jiným. Nové kontroly nejdřív jen varují: do data ve zprávě je to upozornění, od něj se nasazení zastaví.",
    },
    fix: {
      en: "Either lower runtime.size or runtime.scale.maxReplicas in platform.yaml to the reservation, or ask for more: open the app in the portal and choose More capacity. The platform team reviews the request, and once it's approved the next build passes.",
      cs: "Buď v platform.yaml sniž runtime.size nebo runtime.scale.maxReplicas na rezervaci, nebo požádej o víc: otevři aplikaci v portálu a zvol Víc výkonu. Žádost posoudí tým platformy a po schválení další sestavení projde.",
    },
    prompt: {
      en: "The delivery pipeline found that platform.yaml asks for more capacity than the app has reserved in an environment (the message names the environment, the size and maxReplicas, and the reservation). Lower runtime.size and runtime.scale.maxReplicas (or the override under environments.<env>) so they stay within the reservation, unless the app really needs more; then leave platform.yaml as it is and tell me to request More capacity in the portal.",
      cs: "Delivery pipeline zjistila, že platform.yaml chce víc výkonu, než má aplikace v některém prostředí rezervováno (zpráva uvádí prostředí, velikost a maxReplicas a rezervaci). Sniž runtime.size a runtime.scale.maxReplicas (nebo jejich přepsání pod environments.<env>), aby se vešly do rezervace, pokud aplikace opravdu nepotřebuje víc; pak platform.yaml nech být a řekni mi, ať v portálu požádám o Víc výkonu.",
    },
  },
  // A public website's publish (ADR-0080, amended 2026-11-30): the reason its publish job wrote, never the app's text.
  "website-secret": {
    title: { en: "A password, key or token is in the website's pages", cs: "Ve stránkách webu je heslo, klíč nebo token" },
    text: {
      en: "Before it publishes, the platform looks for passwords, keys and tokens in every file of public/, because anybody can read them on a website. It found one, so nothing was published: the website still shows the version from before.",
      cs: "Před zveřejněním platforma hledá hesla, klíče a tokeny ve všech souborech ve složce public/, protože na webu si je může přečíst kdokoli. Jeden našla, takže se nic nezveřejnilo: web dál ukazuje předchozí verzi.",
    },
    fix: {
      en: "Ask your AI agent to remove it from the pages and publish again. Tell whoever owns the key that it counts as leaked and must be replaced. A page that needs a key to work needs an application, not a website.",
      cs: "Požádej AI agenta, ať ho ze stránek odstraní a zveřejní je znovu. Dej vědět tomu, komu klíč patří, že se považuje za vyzrazený a musí se nahradit novým. Stránka, která ke své práci potřebuje klíč, patří do aplikace, ne na web.",
    },
    prompt: {
      en: "The platform's secret scan found a password, key or token in the files of public/ and published nothing. Find it (run platform check; look in the HTML, JavaScript and JSON files of public/), remove it, and don't put it anywhere else in the repository: a website has no secret values. Never print or copy the value. Tell me in one plain sentence that the value counts as leaked and must be replaced by whoever owns it, and that a page that needs a key needs an application. Then push again.",
      cs: "Kontrola tajných hodnot platformy našla v souborech ve složce public/ heslo, klíč nebo token a nic nezveřejnila. Najdi ho (spusť platform check; podívej se do HTML, JavaScriptu a JSON souborů v public/), odstraň ho a nedávej ho nikam jinam do repozitáře: web žádné tajné hodnoty nemá. Hodnotu nikdy nevypisuj ani nekopíruj. Napiš mi jednou jednoduchou větou, že se hodnota považuje za vyzrazenou a ten, komu patří, ji musí nahradit, a že stránka, která potřebuje klíč, patří do aplikace. Pak pushni znovu.",
    },
  },
  "website-not-ready": {
    title: { en: "The website isn't ready to publish yet", cs: "Web ještě není připravený na zveřejnění" },
    text: {
      en: "The platform couldn't publish because the place that stores the website's pages isn't fully set up yet. This is on the platform's side, not in your pages, and the platform team has been told. The website still shows the version from before.",
      cs: "Platforma nemohla zveřejnit, protože místo, kde jsou uložené stránky webu, ještě není úplně nachystané. Je to na straně platformy, ne ve tvých stránkách, a tým platformy už o tom ví. Web dál ukazuje předchozí verzi.",
    },
    fix: {
      en: "Nothing to change in the pages. Publish again in a few minutes; if it keeps failing, the platform team is on it.",
      cs: "Na stránkách nic neměň. Za pár minut je zveřejni znovu; když to dál nejde, tým platformy na tom pracuje.",
    },
    prompt: {
      en: "Publishing the website failed on the platform's side: the storage of its pages isn't fully set up yet. Don't change the pages for it. Tell me in one plain sentence that the platform team has been told, and push again in a few minutes (an empty commit is fine) with my OK.",
      cs: "Zveřejnění webu selhalo na straně platformy: úložiště jeho stránek ještě není úplně nachystané. Stránky kvůli tomu neměň. Napiš mi jednou jednoduchou větou, že tým platformy už o tom ví, a za pár minut s mým souhlasem pushni znovu (stačí prázdný commit).",
    },
  },
  "website-content": {
    title: { en: "A file of the website can't be published", cs: "Soubor webu nejde zveřejnit" },
    text: {
      en: "The platform checks the website's files once more before it publishes them, and something in public/ stopped it: the start page or the 'page not found' page the website is set up with is missing, a file isn't a web file or has an odd name, or the website has more than 10,000 files or 500 MB. Nothing was published: the website still shows the version from before.",
      cs: "Platforma soubory webu před zveřejněním ještě jednou kontroluje a ve složce public/ ji něco zastavilo: chybí úvodní stránka nebo stránka „nenalezeno“, se kterou je web nastavený, soubor není webový nebo má zvláštní název, nebo má web víc než 10 000 souborů nebo 500 MB. Nic se nezveřejnilo: web dál ukazuje předchozí verzi.",
    },
    fix: {
      en: "Ask your AI agent to run platform check, fix what it reports and publish again.",
      cs: "Požádej AI agenta, ať spustí platform check, opraví, co najde, a zveřejní znovu.",
    },
    prompt: {
      en: "The platform refused to publish the files of public/. Run platform check and fix every finding. The top of public/ must hold the start page and the 'page not found' page the website is set up with (index.html and 404.html, unless the platform team set others), every file must be a web file with a plain name, and the website stays under 10,000 files and 500 MB. Then push again.",
      cs: "Platforma odmítla zveřejnit soubory ve složce public/. Spusť platform check a oprav všechno, co najde. Přímo v public/ musí být úvodní stránka a stránka „nenalezeno“, se kterými je web nastavený (index.html a 404.html, pokud tým platformy nenastavil jiné), každý soubor musí být webový s obyčejným názvem a web musí zůstat pod 10 000 soubory a 500 MB. Pak pushni znovu.",
    },
  },
  "website-publish": {
    title: { en: "The change wasn't published", cs: "Změna se nezveřejnila" },
    text: {
      en: "The platform couldn't publish this change, and none of its checks names the reason. The website still shows the version from before.",
      cs: "Platforma tuhle změnu nedokázala zveřejnit a žádná z jejích kontrol neříká proč. Web dál ukazuje předchozí verzi.",
    },
    fix: {
      en: "Publish again. If it fails again, ask the platform team and send them the link to the failed publish.",
      cs: "Zveřejni ji znovu. Když to zase selže, napiš týmu platformy a pošli mu odkaz na nepovedené zveřejnění.",
    },
    prompt: {
      en: "Publishing the website failed, and no check names the reason. Run platform check and fix anything it reports, then push again with my OK. If it fails again with nothing to fix, tell me in one plain sentence to ask the platform team, with the link to the run.",
      cs: "Zveřejnění webu selhalo a žádná kontrola neříká proč. Spusť platform check, oprav, co najde, a s mým souhlasem pushni znovu. Když to zase selže a není co opravit, napiš mi jednou jednoduchou větou, ať se obrátím na tým platformy, a přidej odkaz na běh.",
    },
  },
};

/**
 * Checks of an app definition (apps/<slug>/app.yaml in platform-config), not of the app repository:
 * `platform validate app`, the pull request's build validation and the portal's request forms report
 * them (ADR-0052). Their findings carry the ID as `checkId`.
 */
export const DEFINITION_CHECK_IDS = [
  "front-door-domain-name",
  "cell-unknown",
  "cell-capacity",
  "cell-subnet-capacity",
  "decommission-grace",
  "decommission-tombstone",
  "decommission-immediate",
  "network-mode-change",
  "cell-change",
  "slug-reuse-generation",
  "slug-reuse-incarnation",
  "incarnation-fixed",
  "deleted-archive",
  "kind-fixed",
  "website-offered",
  "website-one-environment",
  "website-draft-branch",
  "reserved-subdomain-demo",
] as const;
export type DefinitionCheckId = (typeof DEFINITION_CHECK_IDS)[number];

export const DEFINITION_EXPLANATIONS: Readonly<Record<DefinitionCheckId, CheckExplanation>> = {
  "front-door-domain-name": {
    title: { en: "Two custom domains would share one name in the platform", cs: "Dvě vlastní domény by v platformě měly stejný název" },
    text: {
      en: "Inside the platform each custom domain is stored under a name made from its address, with every dot turned into a hyphen. So orders-test.contoso.com and orders.test.contoso.com get the same name, and in the same environment one app's deployment would take over the other app's domain and cut it off.",
      cs: "Platforma si každou vlastní doménu ukládá pod názvem odvozeným z její adresy, kde se každá tečka změní na pomlčku. Adresy orders-test.contoso.com a orders.test.contoso.com tak dostanou stejný název a ve stejném prostředí by nasazení jedné aplikace převzalo doménu té druhé a odpojilo ji.",
    },
    fix: {
      en: "Choose an address that differs from the other app's in more than dots and hyphens, for example by another word. The app that has the address already keeps it.",
      cs: "Vyber adresu, která se od adresy druhé aplikace liší víc než tečkami a pomlčkami, třeba jiným slovem. Aplikace, která adresu už má, si ji nechá.",
    },
    prompt: {
      en: "In the app definition, change environments.<env>.frontDoor.hostName so that, with every dot replaced by a hyphen, it no longer equals the host of the other app named in the message in the same environment. Keep the host inside the same DNS zone, and change nothing else.",
      cs: "V definici aplikace změň environments.<env>.frontDoor.hostName tak, aby se po nahrazení každé tečky pomlčkou už nerovnal adrese druhé aplikace ze zprávy ve stejném prostředí. Adresa ať zůstane ve stejné DNS zóně a nic jiného neměň.",
    },
  },
  "cell-unknown": {
    title: { en: "The app names a capacity cell that doesn't exist", cs: "Aplikace má nastavenou kapacitní buňku, která neexistuje" },
    text: {
      en: "Apps of a network mode run in one of its capacity cells, each a separate hosting environment with its own capacity. The app definition names a cell (environments.<env>.cell) that the instance doesn't have for that network mode.",
      cs: "Aplikace jednoho síťového režimu běží v některé z jeho kapacitních buněk. Každá je samostatné hostingové prostředí s vlastní kapacitou. Definice aplikace uvádí buňku (environments.<env>.cell), kterou instance pro tenhle síťový režim nemá.",
    },
    fix: {
      en: "Name one of the cells the message lists, or leave cell out: the app then runs in cell 01. A running app changes cell only together with its network mode; then the cell must be one of the new mode's.",
      cs: "Uveď jednu z buněk, které zpráva vypisuje, nebo cell vynech: aplikace pak poběží v buňce 01. Běžící aplikace mění buňku jen spolu se síťovým režimem; buňka pak musí patřit novému režimu.",
    },
    prompt: {
      en: "In the app definition, set environments.<env>.cell to one of the cells the message lists for the app's network mode, or remove the key so the app runs in cell 01. Change nothing else.",
      cs: "V definici aplikace nastav environments.<env>.cell na jednu z buněk, které zpráva vypisuje pro síťový režim aplikace, nebo klíč odstraň, aby aplikace běžela v buňce 01. Nic jiného neměň.",
    },
  },
  "cell-capacity": {
    title: { en: "A capacity cell would be promised more than it has", cs: "Kapacitní buňce by se slíbilo víc, než má" },
    text: {
      en: "The apps of a cell share its processor cores. Each app reserves its largest size times its most replicas, and together the reservations must stay within the cell's budget, so one app scaling out never takes what another was promised. With this change the cell's apps would reserve more than the budget; the message names the cell, what's reserved and the budget.",
      cs: "Aplikace jedné buňky sdílejí její procesorová jádra. Každá si rezervuje svou největší velikost krát nejvíc replik a dohromady se rezervace musí vejít do rozpočtu buňky, aby si jedna aplikace při škálování nevzala, co bylo slíbeno jiné. S touhle změnou by aplikace buňky rezervovaly víc, než je rozpočet; zpráva uvádí buňku, kolik je rezervováno a jaký je rozpočet.",
    },
    fix: {
      en: "Ask for a smaller reservation (a smaller size or fewer replicas). If the app really needs it, the platform team can make room: a larger budget for the cell, smaller reservations of other apps, or later another cell.",
      cs: "Požádej o menší rezervaci (menší velikost nebo míň replik). Pokud ji aplikace opravdu potřebuje, tým platformy může udělat místo: větší rozpočet buňky, menší rezervace jiných aplikací, nebo později další buňku.",
    },
    prompt: {
      en: "In the app definition, lower environments.<env>.capacity (size or maxReplicas) so the cell named in the message stays within its budget, or remove capacity to use the instance default if that is smaller. Don't change other apps' definitions or instance.yaml; the platform team decides those.",
      cs: "V definici aplikace sniž environments.<env>.capacity (size nebo maxReplicas), aby se buňka ze zprávy vešla do svého rozpočtu, nebo capacity odstraň a použij výchozí rezervaci instance, pokud je menší. Definice jiných aplikací ani instance.yaml neměň, o nich rozhoduje tým platformy.",
    },
  },
  "cell-subnet-capacity": {
    title: { en: "A capacity cell's network would run out of addresses", cs: "Síti kapacitní buňky by došly adresy" },
    text: {
      en: "In a network mode with its own virtual network, every running copy of an app needs room in the cell's subnet, and a subnet can't grow once the cell exists. Together the apps of the cell would be allowed more replicas than the subnet holds; the message names the cell, the replicas and the subnet's limit.",
      cs: "V síťovém režimu s vlastní virtuální sítí potřebuje každá běžící kopie aplikace místo v podsíti buňky a podsíť se po vytvoření buňky už nedá zvětšit. Aplikace buňky by dohromady směly běžet ve víc replikách, než se do podsítě vejde; zpráva uvádí buňku, počet replik a limit podsítě.",
    },
    fix: {
      en: "Ask for fewer replicas (maxReplicas). If the app needs them, ask the platform team: another cell with its own subnet comes with a later release.",
      cs: "Požádej o míň replik (maxReplicas). Pokud je aplikace potřebuje, obrať se na tým platformy: další buňka s vlastní podsítí přijde v pozdější verzi.",
    },
    prompt: {
      en: "In the app definition, lower environments.<env>.capacity.maxReplicas so the sum of maxReplicas in the cell named in the message stays within its subnet's limit. Change nothing else.",
      cs: "V definici aplikace sniž environments.<env>.capacity.maxReplicas, aby se součet maxReplicas v buňce ze zprávy vešel do limitu její podsítě. Nic jiného neměň.",
    },
  },
  "decommission-grace": {
    title: { en: "The app would be deleted before its grace period ends", cs: "Aplikace by se smazala dřív, než skončí ochranná lhůta" },
    text: {
      en: "When an app is decommissioned, it stops first and stays complete for a grace period, so its owner can still cancel or take out what must be kept. The instance sets how many days that is. The deletion date in the app definition (decommission.deleteAfter) is earlier than the request day plus that grace period, or the request day was changed after the request was approved.",
      cs: "Při vyřazení se aplikace nejdřív zastaví a po ochrannou lhůtu zůstane celá, aby vlastník mohl vyřazení ještě zrušit nebo si odnést, co má zůstat. Kolik dní lhůta trvá, určuje instance. Datum smazání v definici aplikace (decommission.deleteAfter) je dřív než den žádosti plus ochranná lhůta, nebo se den žádosti po schválení změnil.",
    },
    fix: {
      en: "Set the deletion date to the date the message names or later, and keep the request day as it was. To delete sooner, the platform team would have to shorten the grace period of the whole instance.",
      cs: "Nastav datum smazání na den ze zprávy nebo pozdější a den žádosti nech, jak byl. Smazat dřív by šlo jen tak, že tým platformy zkrátí ochrannou lhůtu celé instance.",
    },
    prompt: {
      en: "In the app definition, set decommission.deleteAfter to the date the message names or later. Don't change decommission.requestedOn or anything else.",
      cs: "V definici aplikace nastav decommission.deleteAfter na datum ze zprávy nebo pozdější. Neměň decommission.requestedOn ani nic jiného.",
    },
  },
  "decommission-tombstone": {
    title: { en: "An app in its delete phase can't come back", cs: "Aplikace ve fázi mazání se nedá vrátit" },
    text: {
      en: "Once the deletion date of a decommissioned app has passed (decommission.deleteAfter, or the request day for an immediate deletion), the platform deletes the app and then finds out by itself that nothing is left. Its definition stays as it is. Once the app is deleted, a new app may use its name again: the new app's request moves this definition to the archive of deleted apps (apps-deleted/) and starts with a higher generation. This change removes the decommission block or changes its dates after that day, which would bring back an app that is being deleted or is gone.",
      cs: "Jakmile u vyřazené aplikace uplyne datum smazání (decommission.deleteAfter, u okamžitého smazání den žádosti), platforma aplikaci smaže a pak sama zjistí, že nic nezbylo. Její definice zůstane, jak je. Jakmile je aplikace smazaná, může její jméno znovu použít nová aplikace: žádost o novou aplikaci přesune tuhle definici do archivu smazaných aplikací (apps-deleted/) a začne s vyšší generací. Tahle změna po tom dni odstraňuje blok decommission nebo mění jeho data, čímž by vracela aplikaci, která se maže nebo už je pryč.",
    },
    fix: {
      en: "Leave the decommission block as it is on the default branch. If you need the app again, request a new app: under another name, or under this name once the portal shows the app as deleted. Data of a deleted app can only be recovered by the platform team, within the recovery windows the decommissioning runbook lists.",
      cs: "Blok decommission nech, jak je na výchozí větvi. Pokud aplikaci zase potřebuješ, požádej o novou: pod jiným jménem, nebo pod tímhle, jakmile portál ukáže aplikaci jako smazanou. Data smazané aplikace umí obnovit jen tým platformy, a to v lhůtách, které uvádí runbook k vyřazení.",
    },
    prompt: {
      en: "Revert the change to the decommission block of this app definition (keep requestedOn, deleteAfter and immediate as they are on the default branch, and don't remove the block). If a new app is needed, it is requested in the portal as a new app (with another slug, or with this slug once the app is deleted); don't edit this definition into a new app.",
      cs: "Vrať změnu bloku decommission v téhle definici aplikace (requestedOn, deleteAfter a immediate nech jako na výchozí větvi a blok neodstraňuj). Pokud je potřeba nová aplikace, požádá se o ni v portálu jako o novou (s jiným slugem, nebo s tímhle, až bude aplikace smazaná); tuhle definici na novou aplikaci nepřepisuj.",
    },
  },
  "decommission-immediate": {
    title: { en: "Only an app without production can be deleted immediately", cs: "Hned smazat jde jen aplikace bez produkce" },
    text: {
      en: "Usually a decommissioned app stops first and is deleted only after a grace period, so mistakes can still be undone. An app that never ran in production may skip that wait: it is deleted right after the request is approved, and nothing can be cancelled. An app with production may skip it only on an instance for developing the platform that allows it (decommission.allowImmediateWithProduction in the instance settings); an instance that runs apps people rely on doesn't. This app definition asks for that (decommission.immediate) although the app has a production environment and the instance doesn't allow it, the deletion date isn't the request day, or the choice was changed after the request was approved.",
      cs: "Vyřazená aplikace se obvykle nejdřív zastaví a smaže se až po ochranné lhůtě, aby se dala chyba ještě vrátit. Aplikace, která nikdy neběžela v produkci, může čekání přeskočit: smaže se hned po schválení žádosti a nic se nedá zrušit. Aplikace s produkcí ho může přeskočit jen na instanci pro vývoj platformy, která to dovoluje (decommission.allowImmediateWithProduction v nastavení instance); instance, kde běží aplikace, na které se lidé spoléhají, to nedovoluje. Tahle definice aplikace o to žádá (decommission.immediate), ačkoli aplikace má produkční prostředí a instance to nedovoluje, datum smazání není den žádosti, nebo se volba po schválení žádosti změnila.",
    },
    fix: {
      en: "For an app with production, ask for an ordinary decommissioning: it stops and is deleted after the grace period. Without production, keep the deletion date equal to the request day. Once a request is approved, immediate can't be switched on or off; cancel and ask again instead.",
      cs: "U aplikace s produkcí požádej o běžné vyřazení: zastaví se a smaže se po ochranné lhůtě. Bez produkce nech datum smazání stejné jako den žádosti. Po schválení žádosti už se okamžité smazání zapnout ani vypnout nedá; místo toho žádost zruš a požádej znovu.",
    },
    prompt: {
      en: "In the app definition, if the app has an environment of kind prod and the message says the instance doesn't allow immediate deletion with production, remove decommission.immediate and set decommission.deleteAfter to the date the message names or later; otherwise set decommission.deleteAfter equal to decommission.requestedOn. If the default branch already has the decommission block, keep immediate as it is there. Don't change instance.yaml. Change nothing else.",
      cs: "V definici aplikace: pokud má aplikace prostředí druhu prod a zpráva říká, že instance okamžité smazání s produkcí nedovoluje, odstraň decommission.immediate a nastav decommission.deleteAfter na datum ze zprávy nebo pozdější; jinak nastav decommission.deleteAfter stejně jako decommission.requestedOn. Pokud blok decommission už je na výchozí větvi, nech immediate tak, jak je tam. instance.yaml neměň. Nic jiného neměň.",
    },
  },
  "network-mode-change": {
    title: { en: "A network mode change the platform can't make", cs: "Změna síťového režimu, kterou platforma neumí" },
    text: {
      en: "The network mode decides how an app is connected: to the internet only, or also to the company's internal systems. The platform can move an app that already runs in an environment between From the internet (externalOnly) and Internet + internal systems (externalHybrid), in any capacity cell: it deletes the app there and creates it again in the other network, in a set order, with a short outage. It can't make this change, because Internal only isn't available yet or the change isn't between those two modes. If this change were merged, the app would be left half-moved and broken in that environment.",
      cs: "Síťový režim určuje, jak je aplikace připojená: jen do internetu, nebo i k interním systémům firmy. Aplikaci, která už v prostředí běží, umí platforma přesunout mezi režimy Z internetu (externalOnly) a Z internetu + interní systémy (externalHybrid), v libovolné kapacitní buňce: smaže ji tam a v druhé síti ji v přesném pořadí vytvoří znovu, s krátkým výpadkem. Tuhle změnu ale neumí, protože režim Jen interně zatím není k dispozici, nebo nejde o přesun mezi těmi dvěma režimy. Kdyby se změna sloučila, aplikace by v tom prostředí zůstala napůl přesunutá a nefungovala by.",
    },
    fix: {
      en: "Keep the network mode the app has on the default branch. A move between From the internet and Internet + internal systems is fine; the owner can ask for it on the app's page in the portal, which also picks a capacity cell of the new mode with room for the app. A new environment can start in any mode the instance offers. For anything else, ask the platform team: they can remove the environment from the app and add it back in the new mode in a later request, but everything the app has there, its data included, is deleted.",
      cs: "Nech síťový režim, který má aplikace na výchozí větvi. Přesun mezi režimy Z internetu a Z internetu + interní systémy je v pořádku; vlastník o něj může požádat na stránce aplikace v portálu, který zároveň vybere kapacitní buňku nového režimu, kde je pro aplikaci místo. Nové prostředí může začít v libovolném režimu, který instance nabízí. S čímkoli jiným se obrať na tým platformy: může prostředí z aplikace odebrat a v pozdější žádosti ho přidat zpátky v novém režimu, ale všechno, co tam aplikace má, včetně dat, se smaže.",
    },
    prompt: {
      en: "In the app definition, set environments.<env>.networkMode of the environment the message names back to its value on the default branch, and keep environments.<env>.cell as it is there. Change nothing else.",
      cs: "V definici aplikace vrať environments.<env>.networkMode prostředí ze zprávy na hodnotu z výchozí větve a environments.<env>.cell nech, jak je tam. Nic jiného neměň.",
    },
  },
  "cell-change": {
    title: { en: "A running app can't move to another capacity cell of its network mode", cs: "Běžící aplikaci nejde přesunout do jiné kapacitní buňky jejího síťového režimu" },
    text: {
      en: "Each capacity cell is a separate hosting environment with its own capacity. The app already runs in this environment, and the change names another cell of the same network mode. The platform can't move a running app between the cells of one network mode. It changes the cell only when it moves the app to the other network mode, because it creates the app again there anyway. If this change were merged, the app's next update in that environment would fail.",
      cs: "Každá kapacitní buňka je samostatné hostingové prostředí s vlastní kapacitou. Aplikace už v tomhle prostředí běží a změna uvádí jinou buňku stejného síťového režimu. Platforma neumí běžící aplikaci přesunout mezi buňkami jednoho síťového režimu. Buňku mění jen tehdy, když aplikaci přesouvá do druhého síťového režimu, protože ji tam stejně vytváří znovu. Kdyby se změna sloučila, další aktualizace aplikace v tom prostředí by selhala.",
    },
    fix: {
      en: "Keep the cell the app has on the default branch. If its cell is short of room, ask the platform team for capacity there.",
      cs: "Nech buňku, kterou má aplikace na výchozí větvi. Pokud je v její buňce málo místa, požádej tým platformy o kapacitu.",
    },
    prompt: {
      en: "In the app definition, set environments.<env>.cell of the environment the message names back to its value on the default branch, or remove the key if the default branch has none. Change nothing else.",
      cs: "V definici aplikace vrať environments.<env>.cell prostředí ze zprávy na hodnotu z výchozí větve, nebo klíč odstraň, pokud ho výchozí větev nemá. Nic jiného neměň.",
    },
  },
  "slug-reuse-generation": {
    title: { en: "A new app with a deleted app's name needs a higher generation", cs: "Nová aplikace se jménem smazané aplikace potřebuje vyšší generaci" },
    text: {
      en: "Once an app is deleted, a new app may use its name (slug) again. Some parts of the deleted app, such as its key vault, stay soft-deleted for a while, and names that must be unique in the whole cloud would clash with them. The generation in the app definition (generation) is part of those names: a new app with the same slug gets new names only when its generation is above that of every deleted app with the slug. Their definitions are kept in apps-deleted/<slug>/. This app definition's generation isn't above them.",
      cs: "Když se aplikace smaže, může její jméno (slug) znovu použít nová aplikace. Některé části smazané aplikace, třeba její trezor klíčů, ale ještě nějakou dobu zůstávají smazané jen dočasně a názvy, které musí být jedinečné v celém cloudu, by se s nimi srazily. Generace v definici aplikace (generation) je součástí těch názvů: nová aplikace se stejným slugem dostane nové názvy jen tehdy, když má generaci vyšší než každá smazaná aplikace s tímhle slugem. Jejich definice zůstávají v apps-deleted/<slug>/. Generace téhle definice aplikace vyšší není.",
    },
    fix: {
      en: "Set generation to the number the message names: one above the highest generation in the archive. The portal does this by itself when it requests a new app with a deleted app's name.",
      cs: "Nastav generation na číslo ze zprávy: o jedna vyšší než nejvyšší generace v archivu. Portál to udělá sám, když žádá o novou aplikaci se jménem smazané aplikace.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml, set generation to the number the message names, one above the highest generation of the definitions in apps-deleted/<slug>/. Don't change the archived definitions in apps-deleted/ or anything else.",
      cs: "V definici aplikace apps/<slug>/app.yaml nastav generation na číslo ze zprávy, o jedna vyšší než nejvyšší generace definic v apps-deleted/<slug>/. Archivované definice v apps-deleted/ ani nic jiného neměň.",
    },
  },
  "slug-reuse-incarnation": {
    title: { en: "A new app with a deleted app's name needs a higher incarnation", cs: "Nová aplikace se jménem smazané aplikace potřebuje vyšší inkarnaci" },
    text: {
      en: "Once an app is deleted, a new app may use its name (slug) again. Its sign-in registration in the company's directory can't simply take the deleted app's: the directory keeps a deleted registration for 30 days with its name, and that name can never change. So each app with a given slug gets its own registration, told apart by its incarnation (incarnation in the app definition): 0 for the first app with the slug, one more for every app after it. Nobody sees it; the app's name at sign-in stays the same. The definitions of the deleted apps with the slug are kept in apps-deleted/<slug>/, and this app definition's incarnation isn't above theirs (a definition without it counts as 0).",
      cs: "Když se aplikace smaže, může její jméno (slug) znovu použít nová aplikace. Její registrace pro přihlášení ve firemním adresáři ale nemůže jednoduše převzít tu smazanou: adresář drží smazanou registraci 30 dní i s jejím názvem a ten se nikdy nedá změnit. Každá aplikace s daným slugem proto dostane vlastní registraci, rozlišenou inkarnací (incarnation v definici aplikace): 0 pro první aplikaci s tím slugem a o jedna víc pro každou další. Nikdo ji nevidí; název aplikace při přihlášení zůstává stejný. Definice smazaných aplikací s tímhle slugem zůstávají v apps-deleted/<slug>/ a inkarnace téhle definice aplikace není vyšší než jejich (definice bez ní se počítá jako 0).",
    },
    fix: {
      en: "Set incarnation to the number the message names: one above the highest incarnation in the archive. The portal does this by itself when it requests a new app with a deleted app's name.",
      cs: "Nastav incarnation na číslo ze zprávy: o jedna vyšší než nejvyšší inkarnace v archivu. Portál to udělá sám, když žádá o novou aplikaci se jménem smazané aplikace.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml, set incarnation to the number the message names, one above the highest incarnation of the definitions in apps-deleted/<slug>/ (a definition without incarnation counts as 0). Don't change the archived definitions in apps-deleted/ or anything else.",
      cs: "V definici aplikace apps/<slug>/app.yaml nastav incarnation na číslo ze zprávy, o jedna vyšší než nejvyšší inkarnace definic v apps-deleted/<slug>/ (definice bez incarnation se počítá jako 0). Archivované definice v apps-deleted/ ani nic jiného neměň.",
    },
  },
  "incarnation-fixed": {
    title: { en: "An app's incarnation never changes", cs: "Inkarnace aplikace se nikdy nemění" },
    text: {
      en: "The incarnation in the app definition (incarnation) tells apart the apps that have had the same name (slug) one after another: 0 for the first, one more for every app after it. It names the app's sign-in registration in the company's directory, and the directory never lets that name change. If the incarnation changed, the platform would create a second registration for the same app: a new client ID and secret, the people and groups assigned again, and the old registration left behind. So it is set once, when the app is requested, and stays for the app's whole life. This change sets it to another value than the default branch has.",
      cs: "Inkarnace v definici aplikace (incarnation) rozlišuje aplikace, které měly postupně stejné jméno (slug): 0 pro první a o jedna víc pro každou další. Pojmenovává registraci aplikace pro přihlášení ve firemním adresáři a adresář ten název nikdy nedovolí změnit. Kdyby se inkarnace změnila, platforma by stejné aplikaci založila druhou registraci: nové ID klienta a tajemství, znovu přiřazené lidi a skupiny a stará registrace by zůstala viset. Proto se nastaví jednou, při žádosti o aplikaci, a platí po celý její život. Tahle změna ji nastavuje na jinou hodnotu, než má výchozí větev.",
    },
    fix: {
      en: "Keep incarnation as it is on the default branch (no value there means 0). Only a new app with a deleted app's name gets a higher one, in the pull request that moves the deleted app's definition to apps-deleted/<slug>/; the portal writes it.",
      cs: "Nech incarnation tak, jak je na výchozí větvi (bez hodnoty to znamená 0). Vyšší dostane jen nová aplikace se jménem smazané aplikace, a to v pull requestu, který přesouvá definici smazané aplikace do apps-deleted/<slug>/; zapíše ji portál.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml, set incarnation back to its value on the default branch, or remove the key if the default branch has none. Change nothing else.",
      cs: "V definici aplikace apps/<slug>/app.yaml vrať incarnation na hodnotu z výchozí větve, nebo klíč odstraň, pokud ho výchozí větev nemá. Nic jiného neměň.",
    },
  },
  "kind-fixed": {
    title: { en: "An app can't become a website, or a website an app", cs: "Z aplikace nejde udělat web ani naopak" },
    text: {
      en: "The kind in the definition (kind) says what the platform runs: an application (a container with sign-in, and data if it asks for it) or a public website (static files on the company address, without sign-in). The two are built, hosted and delivered in different ways, with different resources in the cloud, so the kind is set when the app is requested and never changes. This change sets another kind than the default branch has.",
      cs: "Druh v definici (kind) říká, co platforma provozuje: aplikaci (kontejner s přihlášením a daty, pokud o ně požádá) nebo veřejný web (statické soubory na firemní adrese, bez přihlášení). Obojí se sestavuje, hostuje i nasazuje jinak a v cloudu k tomu patří jiné prostředky, proto se druh nastaví při žádosti a už se nemění. Tahle změna nastavuje jiný druh, než má výchozí větev.",
    },
    fix: {
      en: "Keep kind as it is on the default branch (no value there means app). If you need the other kind, request a new app or website in the portal, and decommission this one once you no longer need it.",
      cs: "Nech kind tak, jak je na výchozí větvi (bez hodnoty to znamená aplikace). Když potřebuješ druhý druh, požádej v portálu o novou aplikaci nebo web a tenhle zruš, až ho už nebudeš potřebovat.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml, set kind back to its value on the default branch, or remove the key if the default branch has none. Change nothing else.",
      cs: "V definici aplikace apps/<slug>/app.yaml vrať kind na hodnotu z výchozí větve, nebo klíč odstraň, pokud ho výchozí větev nemá. Nic jiného neměň.",
    },
  },
  "website-offered": {
    title: { en: "This platform doesn't offer websites", cs: "Tahle platforma weby nenabízí" },
    text: {
      en: "A website is public: anybody on the internet can read it, without signing in. The company decides whether it wants that, so the platform offers websites only when the platform team has turned them on (newApps.websites.enabled in the platform settings). Here they are off, so a new website can't be requested. Websites that already exist keep running.",
      cs: "Web je veřejný: může si ho přečíst kdokoli na internetu, bez přihlášení. O tom rozhoduje firma, proto platforma weby nabízí jen tehdy, když je tým platformy zapnul (newApps.websites.enabled v nastavení platformy). Tady jsou vypnuté, takže o nový web nejde požádat. Weby, které už existují, běží dál.",
    },
    fix: {
      en: "Ask the platform team whether websites can be turned on. Or request an application instead: it has sign-in, so only the people you choose can open it.",
      cs: "Zeptej se týmu platformy, jestli jde weby zapnout. Nebo místo toho požádej o aplikaci: ta má přihlášení, takže ji otevřou jen lidé, které vybereš.",
    },
    prompt: {
      en: "This needs a person: ask a platform admin to set newApps.websites.enabled to true in instance.yaml through the portal's Settings, or change the request into an application (remove kind: website). Don't change instance.yaml yourself.",
      cs: "Tohle musí udělat člověk: požádej správce platformy, aby v nastavení portálu zapnul newApps.websites.enabled v instance.yaml, nebo změň žádost na aplikaci (odstraň kind: website). Sám instance.yaml neměň.",
    },
  },
  "website-one-environment": {
    title: { en: "A website runs in exactly one environment", cs: "Web běží právě v jednom prostředí" },
    text: {
      en: "A public website is published in one environment only, the one where it has its company address. It has no test copy in another environment and nothing is promoted from one environment to the next: a push to the default branch is live within about a minute. To try a change first, push it to the branch draft: the platform publishes it on the draft's own address, which nobody finds unless you share it. This definition lists another number of environments.",
      cs: "Veřejný web se zveřejňuje jen v jednom prostředí, tam, kde má svou firemní adresu. Nemá testovací kopii v jiném prostředí a nic se z jednoho prostředí do dalšího nepřenáší: push do výchozí větve je venku zhruba do minuty. Když chceš změnu nejdřív vyzkoušet, pushni ji do větve draft: platforma ji zveřejní na vlastní adrese konceptu, kterou nikdo nenajde, dokud ji nesdílíš. Tahle definice uvádí jiný počet prostředí.",
    },
    fix: {
      en: "Keep only the environment where the website has its company address (the portal picks the production one when it can). Remove the others from environments.",
      cs: "Nech jen prostředí, kde má web svou firemní adresu (portál vybírá produkční, když to jde). Ostatní z environments odeber.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml of this website, keep exactly one entry under environments: the one with the website's company address (frontDoor.hostName), preferring an environment of kind prod. Remove the other entries. Change nothing else.",
      cs: "V definici aplikace apps/<slug>/app.yaml tohohle webu nech pod environments právě jednu položku: tu s firemní adresou webu (frontDoor.hostName), přednostně prostředí druhu prod. Ostatní položky odstraň. Nic jiného neměň.",
    },
  },
  "website-draft-branch": {
    title: { en: "A website's default branch can't be draft", cs: "Výchozí větev webu nemůže být draft" },
    text: {
      en: "A website publishes two branches: its default branch on its company address, and the branch draft on the draft's own address, to try changes before they go live. So the default branch must have another name than draft, or every push would be both the draft and the live website.",
      cs: "Web zveřejňuje dvě větve: výchozí větev na své firemní adrese a větev draft na vlastní adrese konceptu, kde se dají změny vyzkoušet, než půjdou ven. Výchozí větev se proto musí jmenovat jinak než draft, jinak by každý push byl zároveň konceptem i živým webem.",
    },
    fix: {
      en: "Give the website's repository another default branch, such as main, and set repository.defaultBranch to it.",
      cs: "Dej repozitáři webu jinou výchozí větev, třeba main, a nastav ji v repository.defaultBranch.",
    },
    prompt: {
      en: "In the app definition apps/<slug>/app.yaml of this website, set repository.defaultBranch to the repository's real default branch, which must not be draft (main unless the repository uses another). Change nothing else.",
      cs: "V definici aplikace apps/<slug>/app.yaml tohohle webu nastav repository.defaultBranch na skutečnou výchozí větev repozitáře, která nesmí být draft (main, pokud repozitář nepoužívá jinou). Nic jiného neměň.",
    },
  },
  "deleted-archive": {
    title: { en: "The archive of deleted apps changes in a way that isn't allowed", cs: "Archiv smazaných aplikací se mění nedovoleným způsobem" },
    text: {
      en: "When a new app takes the name of a deleted app, the deleted app's definition moves unchanged from apps/<slug>/app.yaml to apps-deleted/<slug>/<requestedOn>/app.yaml, a folder named for the day its decommissioning was requested. The platform never sets anything up from this archive; it is the record of deleted apps. So a definition enters the archive only by that move and only once the app's deletion date (decommission.deleteAfter) has passed. Once archived, it never changes and stays, with one exception: a definition archived before the platform found the app deleted may move back unchanged to apps/<slug>/app.yaml, as long as no new app has the slug. The archive holds nothing but these app.yaml files. This change breaks one of these rules; the message says which.",
      cs: "Když si nová aplikace vezme jméno smazané aplikace, definice smazané aplikace se beze změny přesune z apps/<slug>/app.yaml do apps-deleted/<slug>/<requestedOn>/app.yaml, do složky pojmenované podle dne, kdy se o vyřazení požádalo. Z tohohle archivu platforma nikdy nic nezakládá, je to záznam o smazaných aplikacích. Definice se proto do archivu dostane jen takovým přesunem a jen tehdy, když už uplynulo datum smazání aplikace (decommission.deleteAfter). Jakmile v archivu je, už se nemění a zůstává tam, s jedinou výjimkou: definici přesunutou do archivu dřív, než platforma zjistila, že je aplikace smazaná, jde beze změny vrátit do apps/<slug>/app.yaml, dokud tenhle slug nemá žádná nová aplikace. Archiv neobsahuje nic jiného než tyhle soubory app.yaml. Tahle změna některé z pravidel porušuje; které, říká zpráva.",
    },
    fix: {
      en: "Move the deleted app's app.yaml exactly as it is on the default branch into the folder named for its decommission.requestedOn, and remove its delivery.yml. Move only an app whose deletion date has passed: the portal offers its name once the app is deleted. Leave everything already in apps-deleted/ as it is on the default branch; only a definition archived too early may move back unchanged, while no new app has its slug (the decommissioning runbook says how).",
      cs: "Přesuň app.yaml smazané aplikace přesně tak, jak je na výchozí větvi, do složky pojmenované podle jejího decommission.requestedOn a odstraň její delivery.yml. Přesouvej jen aplikaci, které už uplynulo datum smazání: portál nabídne její jméno, jakmile je aplikace smazaná. Všechno, co už v apps-deleted/ je, nech tak, jak je na výchozí větvi; jen definici archivovanou předčasně jde beze změny vrátit zpátky, dokud její slug nemá žádná nová aplikace (jak na to, popisuje runbook k vyřazení).",
    },
    prompt: {
      en: "Restore every file under apps-deleted/ that exists on the default branch to its content there, unless this change moves it back unchanged to apps/<slug>/app.yaml and the default branch has no apps/<slug>/app.yaml. Make an archived definition this change adds an exact copy of apps/<slug>/app.yaml from the default branch, at apps-deleted/<slug>/<its decommission.requestedOn>/app.yaml, with nothing else in that folder; if that app's decommission.deleteAfter is still in the future, undo the move instead. Change nothing else.",
      cs: "Každý soubor v apps-deleted/, který existuje na výchozí větvi, vrať na jeho obsah z výchozí větve, ledaže ho tahle změna beze změny vrací do apps/<slug>/app.yaml a výchozí větev žádný apps/<slug>/app.yaml nemá. Archivovanou definici, kterou tahle změna přidává, udělej přesnou kopií apps/<slug>/app.yaml z výchozí větve v apps-deleted/<slug>/<její decommission.requestedOn>/app.yaml a nic jiného do té složky nedávej; pokud je decommission.deleteAfter té aplikace ještě v budoucnu, přesun místo toho zruš. Nic jiného neměň.",
    },
  },
  "reserved-subdomain-demo": {
    title: { en: "The address demo.… is kept for the hosted demo", cs: "Adresa demo.… je vyhrazená pro hostované demo" },
    text: {
      en: "The platform's hosted demo answers on demo.{zone} unless the instance says otherwise, so the first part of an address, demo, is reserved like www or portal: otherwise an app's records would overwrite the demo's. The reservation is new. An app that already has a host starting with demo. keeps it, but a new app, or an app whose address changes, can't take one. An instance that sets its own list of reserved subdomains (dns.reservedSubdomains) decides for itself.",
      cs: "Hostované demo platformy odpovídá na adrese demo.{zóna}, pokud instance neřekne jinak, proto je první část adresy, demo, vyhrazená stejně jako www nebo portal: jinak by záznamy aplikace přepsaly záznamy dema. Vyhrazení je nové. Aplikace, která už adresu začínající demo. má, si ji nechá, ale nová aplikace ani aplikace, které se adresa mění, ji dostat nemůže. Instance, která si seznam vyhrazených subdomén nastaví sama (dns.reservedSubdomains), rozhoduje sama za sebe.",
    },
    fix: {
      en: "Choose another first part for the address, such as the app's name. An app that has a demo. address already, and doesn't change it, needs nothing.",
      cs: "Vyber pro adresu jinou první část, třeba název aplikace. Aplikace, která adresu demo. už má a nemění ji, nemusí dělat nic.",
    },
    prompt: {
      en: "In the app definition, change environments.<env>.frontDoor.hostName so that its first label is not demo (use the app's slug or another word), inside the same DNS zone. If the base already has that host for this environment, don't change it: the message is then wrong, tell the user. Change nothing else.",
      cs: "V definici aplikace změň environments.<env>.frontDoor.hostName tak, aby jeho první část nebyla demo (použij slug aplikace nebo jiné slovo), ve stejné DNS zóně. Pokud tenhle host pro dané prostředí už má cílová větev, neměň ho: zpráva je pak chybná, řekni to uživateli. Nic jiného neměň.",
    },
  },
};

/**
 * Checks of instance.yaml (`platform validate instance`, the pull request's build validation, the
 * portal's Settings area) that have an explanation. log-retention-lifecycle and
 * decommission-immediate-with-production (ADR-0056 amendment 2026-11-21) are warnings; with `--base`,
 * environment-network-in-use is an error (ADR-0027 amendment 2026-11-12).
 */
export const INSTANCE_CHECK_IDS = [
  "log-retention-lifecycle",
  "environment-network-in-use",
  "decommission-immediate-with-production",
  "platform-environment-name",
  "platform-environment-host",
  "platform-environment-role-convention",
  "platform-environment-subscription",
  "environment-token-unique",
  "environment-token-prefix",
  "name-refused-word",
  "prefix-refused-word",
  "environment-naming-new-role",
  "environment-naming-fixed",
  "environment-naming-legacy-to-role",
  "demo-environment-hosts-apps",
  "github-promotion-level",
  "github-app-environments",
  "github-codespaces-host",
] as const;
export type InstanceCheckId = (typeof INSTANCE_CHECK_IDS)[number];

export const INSTANCE_EXPLANATIONS: Readonly<Record<InstanceCheckId, CheckExplanation>> = {
  "log-retention-lifecycle": {
    title: { en: "The platform's logs are kept for less time than the unused-app rule needs", cs: "Logy platformy se drží kratší dobu, než potřebuje pravidlo o nepoužívaných aplikacích" },
    text: {
      en: "The Lifecycle tab counts an app as unused when nobody has used it for a number of days (lifecycle.unusedAfterDaysWithoutRequests). It reads that from the platform's logs, which are kept for observability.logRetentionDays. When the logs are kept for less time than the rule's days, the portal can never see that an app has been unused that long, so no app ever shows as unused. This is a warning: nothing fails.",
      cs: "Záložka Životní cyklus považuje aplikaci za nepoužívanou, když ji nikdo nepoužil určitý počet dní (lifecycle.unusedAfterDaysWithoutRequests). Zjišťuje to z logů platformy, které se drží po dobu observability.logRetentionDays. Když se logy drží kratší dobu, než je počet dní pravidla, portál nikdy neuvidí, že aplikaci tak dlouho nikdo nepoužil, a žádná se jako nepoužívaná neukáže. Je to jen upozornění, nic neselže.",
    },
    fix: {
      en: "Keep the logs at least as long as the unused-app rule (the defaults are 90 days of logs and 60 days for the rule), or shorten the rule. Longer logs cost more: Log Analytics charges for retention beyond the days included with ingestion. The platform pipeline applies the new retention after its approval.",
      cs: "Drž logy aspoň tak dlouho, jak počítá pravidlo o nepoužívaných aplikacích (výchozí je 90 dní logů a 60 dní pro pravidlo), nebo pravidlo zkrať. Delší logy stojí víc: Log Analytics účtuje uchování nad dny zahrnuté v ceně příjmu dat. Novou dobu uchování nasadí platform pipeline po svém schválení.",
    },
    prompt: {
      en: "In instance.yaml, raise observability.logRetentionDays to at least lifecycle.unusedAfterDaysWithoutRequests (or lower that rule if the platform team prefers). Change nothing else.",
      cs: "V instance.yaml zvyš observability.logRetentionDays aspoň na hodnotu lifecycle.unusedAfterDaysWithoutRequests (nebo to pravidlo sniž, pokud to tým platformy preferuje). Nic jiného neměň.",
    },
  },
  "environment-network-in-use": {
    title: { en: "The network of an environment with apps would change", cs: "Změnila by se síť prostředí, ve kterém běží aplikace" },
    text: {
      en: "An environment's network (address ranges, subnets, route table, DNS servers, the hub it connects to) is settled before its first app arrives. Once an app runs there, its containers, private connections and firewall rules depend on those values, and several of them can't be changed in place at all. The change edits the network of an environment that at least one app definition lists.",
      cs: "Síť prostředí (rozsahy adres, podsítě, směrovací tabulka, DNS servery, hub, ke kterému se připojuje) se ustálí před příchodem první aplikace. Jakmile tam nějaká aplikace běží, závisí na těch hodnotách její kontejnery, privátní připojení i pravidla firewallu, a několik z nich se za běhu změnit vůbec nedá. Tahle změna upravuje síť prostředí, které uvádí aspoň jedna definice aplikace.",
    },
    fix: {
      en: "Keep the environment's network as it is on the target branch. A different network for apps needs a new environment, or a migration the network team and the platform team plan together.",
      cs: "Síť prostředí nech, jak je na cílové větvi. Jiná síť pro aplikace znamená nové prostředí, nebo migraci, kterou spolu naplánuje tým sítí a tým platformy.",
    },
    prompt: {
      en: "In instance.yaml, restore the network fields of the environment the message names (hub, the ranges under networkModes.<mode>, route table, DNS servers, VNet) to their values on the target branch. Change nothing else.",
      cs: "V instance.yaml vrať síťová pole prostředí ze zprávy (hub, rozsahy v networkModes.<mode>, směrovací tabulku, DNS servery, VNet) na hodnoty z cílové větve. Nic jiného neměň.",
    },
  },
  "decommission-immediate-with-production": {
    title: { en: "Apps with production may be deleted immediately: for developing the platform only", cs: "Aplikace s produkcí jde smazat hned: jen pro vývoj platformy" },
    text: {
      en: "Usually only an app that never ran in production can be deleted right after its decommissioning request is approved. An app with production stops first and is deleted only after a grace period, so a mistake can still be undone. This instance allows immediate deletion for apps with production too (decommission.allowImmediateWithProduction). That helps while the platform itself is being developed, for example in a sandbox where test apps with a production environment come and go. On an instance that runs apps people rely on it is dangerous: once the platform team approves such a request, the app's production data and its users' access are gone within the next provisioning runs, and nothing can be cancelled. This is a warning: nothing fails.",
      cs: "Hned po schválení žádosti o vyřazení jde obvykle smazat jen aplikace, která nikdy neběžela v produkci. Aplikace s produkcí se nejdřív zastaví a smaže se až po ochranné lhůtě, aby se dala chyba ještě vrátit. Tahle instance dovoluje smazat hned i aplikace s produkcí (decommission.allowImmediateWithProduction). Hodí se to při vývoji samotné platformy, třeba v sandboxu, kde testovací aplikace s produkčním prostředím vznikají a zanikají. Na instanci, kde běží aplikace, na které se lidé spoléhají, je to nebezpečné: jakmile tým platformy takovou žádost schválí, produkční data aplikace i přístup jejích uživatelů jsou během dalších běhů nastavování pryč a nic se nedá zrušit. Je to jen upozornění, nic neselže.",
    },
    fix: {
      en: "On an instance that runs apps people rely on, set decommission.allowImmediateWithProduction to false or remove it: apps with production are then deleted only after the grace period, and only apps without production can be deleted immediately. Keep it on only on an instance for developing the platform.",
      cs: "Na instanci, kde běží aplikace, na které se lidé spoléhají, nastav decommission.allowImmediateWithProduction na false nebo ho odstraň: aplikace s produkcí se pak smažou až po ochranné lhůtě a hned smazat jde jen aplikace bez produkce. Zapnuté to nech jen na instanci pro vývoj platformy.",
    },
    prompt: {
      en: "In instance.yaml, set decommission.allowImmediateWithProduction to false, or remove the key, unless the platform team says this instance is only for developing the platform. Change nothing else.",
      cs: "V instance.yaml nastav decommission.allowImmediateWithProduction na false nebo klíč odstraň, pokud tým platformy neřekne, že tahle instance slouží jen k vývoji platformy. Nic jiného neměň.",
    },
  },
  "platform-environment-name": {
    title: { en: "An environment without network modes must be named platform, and only that one", cs: "Prostředí bez síťových režimů se musí jmenovat platform a žádné jiné" },
    text: {
      en: "The platform environment is the one where the portal runs and no app does: it offers no network mode. Its name is reserved: platform. Every other environment hosts apps, so it offers at least one network mode, and none of them may be called platform. The name is how the platform tells the two kinds apart: the role of an environment (platform or apps) is part of its names in the cloud, and those names never change. This file has an environment whose network modes and name don't fit together.",
      cs: "Platformní prostředí je to, kde běží portál a žádná aplikace: nenabízí žádný síťový režim. Jeho název je vyhrazený: platform. Každé jiné prostředí provozuje aplikace, takže nabízí aspoň jeden síťový režim a žádné se nesmí jmenovat platform. Podle názvu platforma tyhle dva druhy rozlišuje: role prostředí (platform nebo apps) je součástí jeho názvů v cloudu a ty se už nikdy nemění. V tomhle souboru je prostředí, jehož síťové režimy a název k sobě nesedí.",
    },
    fix: {
      en: "Name the environment that hosts only the portal platform, and give it azureNames with the role convention. Give an environment that hosts apps at least one network mode and a name other than platform. Never rename an environment that already exists: add a new one instead.",
      cs: "Prostředí, které provozuje jen portál, pojmenuj platform a dej mu azureNames s konvencí role. Prostředí s aplikacemi dej aspoň jeden síťový režim a jiný název než platform. Existující prostředí nikdy nepřejmenovávej: přidej místo něj nové.",
    },
    prompt: {
      en: "In instance.yaml, make the environment the message names consistent: an environment with no network modes (networkModes: {}) is called platform, has azureNames { convention: role, token: <its kind, prod or nonprod> } and is portal.hostEnvironment; an environment with network modes is not called platform. If the environment exists on the target branch, don't rename it: tell the user that a new environment is needed. Change nothing else.",
      cs: "V instance.yaml uveď prostředí ze zprávy do pořádku: prostředí bez síťových režimů (networkModes: {}) se jmenuje platform, má azureNames { convention: role, token: <jeho druh, prod nebo nonprod> } a je portal.hostEnvironment; prostředí se síťovými režimy se platform nejmenuje. Pokud prostředí existuje na cílové větvi, nepřejmenovávej ho: řekni uživateli, že je potřeba nové prostředí. Nic jiného neměň.",
    },
  },
  "platform-environment-host": {
    title: { en: "The environment without network modes must be the portal's host", cs: "Prostředí bez síťových režimů musí být hostitelem portálu" },
    text: {
      en: "An environment that offers no network mode hosts no app. It exists for the portal and for the parts the whole platform shares, so it has to be the environment the portal runs in (portal.hostEnvironment). Otherwise nothing would use it, while its resources would still be created and paid for.",
      cs: "Prostředí, které nenabízí žádný síťový režim, neprovozuje žádnou aplikaci. Existuje pro portál a pro části, které sdílí celá platforma, takže to musí být prostředí, kde běží portál (portal.hostEnvironment). Jinak by ho nic nepoužívalo, a přesto by se jeho prostředky zakládaly a platilo by se za ně.",
    },
    fix: {
      en: "Set portal.hostEnvironment to this environment. If apps should run in it, give it a network mode instead, and a name other than platform.",
      cs: "Nastav portal.hostEnvironment na tohle prostředí. Pokud v něm mají běžet aplikace, dej mu místo toho síťový režim a jiný název než platform.",
    },
    prompt: {
      en: "In instance.yaml, set portal.hostEnvironment to the environment the message names (the one without network modes). Change nothing else.",
      cs: "V instance.yaml nastav portal.hostEnvironment na prostředí ze zprávy (to bez síťových režimů). Nic jiného neměň.",
    },
  },
  "platform-environment-role-convention": {
    title: { en: "The platform environment always has the role convention for its names", cs: "Platformní prostředí má vždy pro své názvy konvenci role" },
    text: {
      en: "The names of an environment's resources in the cloud follow one of two conventions. The legacy one puts the environment's own name in them, as every environment had before. The role one puts its role and a token in them (for the platform environment rg-contoso-platform-prod, for one with apps rg-contoso-apps-prod). The platform environment is new and has no history, so it has the role convention only: there is no legacy platform environment. This file leaves azureNames out of it, or gives it the legacy convention.",
      cs: "Názvy prostředků prostředí v cloudu se řídí jednou ze dvou konvencí. Starší (legacy) v nich má vlastní název prostředí, jak to měla všechna prostředí dřív. Nová (role) v nich má jeho roli a token (u platformního prostředí rg-contoso-platform-prod, u prostředí s aplikacemi rg-contoso-apps-prod). Platformní prostředí je nové a nemá minulost, takže má jen konvenci role: legacy platformní prostředí neexistuje. V tomhle souboru u něj azureNames chybí, nebo má konvenci legacy.",
    },
    fix: {
      en: "Write azureNames: { convention: role, token: prod } under the platform environment. The token is its kind (prod or nonprod), written out.",
      cs: "Pod platformní prostředí napiš azureNames: { convention: role, token: prod }. Token je jeho druh (prod nebo nonprod), zapsaný výslovně.",
    },
    prompt: {
      en: "In instance.yaml, give the environment named platform azureNames { convention: role, token: <its kind: prod or nonprod> }, and remove any azureNames with the legacy convention. Change nothing else.",
      cs: "V instance.yaml dej prostředí jménem platform azureNames { convention: role, token: <jeho druh: prod nebo nonprod> } a odstraň případné azureNames s konvencí legacy. Nic jiného neměň.",
    },
  },
  "platform-environment-subscription": {
    title: { en: "An environment with apps can't be in the platform environment's subscription", cs: "Prostředí s aplikacemi nemůže být v předplatném platformního prostředí" },
    text: {
      en: "A few names carry no role: the portal's, the hosted demo's and those of the network modes. The platform environment and an environment with apps would give them the same names in one subscription, and the platform's own cleanup of a demo that runs elsewhere could then remove the demo of another environment. The platform environment's subscription is also often shared with services that aren't the platform's, where its identity has only narrow rights. So an environment with apps needs a subscription of its own (production and non-production may share one).",
      cs: "Několik názvů roli neobsahuje: ten portálu, hostovaného dema a názvy síťových režimů. Platformní prostředí a prostředí s aplikacemi by je v jednom předplatném měly stejné a úklid dema, které běží jinde, by pak mohl smazat demo jiného prostředí. Předplatné platformního prostředí se navíc často sdílí se službami, které s platformou nesouvisejí, a její identita tam má jen úzká práva. Prostředí s aplikacemi proto potřebuje vlastní předplatné (produkční a neprodukční ho mohou sdílet).",
    },
    fix: {
      en: "Give the environment with apps a subscription other than the platform environment's.",
      cs: "Dej prostředí s aplikacemi jiné předplatné, než má platformní prostředí.",
    },
    prompt: {
      en: "In instance.yaml, this needs a person: the environment the message names must get a subscription (subscriptionId) other than the platform environment's. Ask the user for it. Don't invent one. Change nothing else.",
      cs: "V instance.yaml to musí udělat člověk: prostředí ze zprávy musí dostat jiné předplatné (subscriptionId), než má platformní prostředí. Zeptej se uživatele. Žádné si nevymýšlej. Nic jiného neměň.",
    },
  },
  "environment-token-unique": {
    title: { en: "Two app environments have the same token in their names", cs: "Dvě prostředí s aplikacemi mají v názvech stejný token" },
    text: {
      en: "The token is the word that stands for an environment in the names of its resources in the cloud (rg-contoso-apps-prod: prod). For an environment from before the role convention it is the environment's name. Two environments with apps must not share one, not even in different subscriptions: their names would clash, their Front Door addresses would get the same label, and their service accounts could not be told apart. The platform environment may share a token with one of them.",
      cs: "Token je slovo, které zastupuje prostředí v názvech jeho prostředků v cloudu (rg-contoso-apps-prod: prod). U prostředí ze starší doby, před konvencí role, je to název prostředí. Dvě prostředí s aplikacemi ho nesmí mít stejný, ani v různých předplatných: jejich názvy by se srazily, jejich adresy přes Front Door by dostaly stejný štítek a jejich servisní účty by se nedaly rozlišit. Platformní prostředí smí mít stejný token jako některé z nich.",
    },
    fix: {
      en: "Give the environment that came later another token (azureNames.token), a word that says what the environment is for, such as east or test.",
      cs: "Prostředí, které přišlo později, dej jiný token (azureNames.token), slovo, které říká, k čemu prostředí je, třeba east nebo test.",
    },
    prompt: {
      en: "In instance.yaml, change azureNames.token of the environment the message names to a word that no other environment with apps has as its token (a legacy environment's token is its name). It has 2 to 8 lower-case letters and digits, starts with a letter, and is not the prefix or a refused word. If the environment exists on the target branch, don't change its token: tell the user. Change nothing else.",
      cs: "V instance.yaml změň azureNames.token prostředí ze zprávy na slovo, které nemá jako token žádné jiné prostředí s aplikacemi (token prostředí legacy je jeho název). Má 2 až 8 malých písmen a číslic, začíná písmenem a není to prefix ani odmítnuté slovo. Pokud prostředí existuje na cílové větvi, jeho token neměň: řekni to uživateli. Nic jiného neměň.",
    },
  },
  "environment-token-prefix": {
    title: { en: "A token can't be the instance prefix", cs: "Token nemůže být prefix instance" },
    text: {
      en: "Names in the cloud start with the instance prefix, then come the role and the token: rg-contoso-apps-prod. A token that is the prefix repeats it in every name (rg-contoso-apps-contoso), which reads as a mistake and makes the names ambiguous.",
      cs: "Názvy v cloudu začínají prefixem instance, pak následuje role a token: rg-contoso-apps-prod. Token, který je stejný jako prefix, by ho v každém názvu zopakoval (rg-contoso-apps-contoso), což vypadá jako chyba a názvy by byly nejednoznačné.",
    },
    fix: {
      en: "Choose another token, usually the environment's name or its kind.",
      cs: "Vyber jiný token, obvykle název prostředí nebo jeho druh.",
    },
    prompt: {
      en: "In instance.yaml, change azureNames.token of the environment the message names to a word other than naming.prefix, usually the environment's name or its kind. If the environment exists on the target branch, don't change its token: tell the user. Change nothing else.",
      cs: "V instance.yaml změň azureNames.token prostředí ze zprávy na jiné slovo než naming.prefix, obvykle název prostředí nebo jeho druh. Pokud prostředí existuje na cílové větvi, jeho token neměň: řekni to uživateli. Nic jiného neměň.",
    },
  },
  "name-refused-word": {
    title: { en: "That word can't be an environment name or a token", cs: "To slovo nemůže být název prostředí ani token" },
    text: {
      en: "The names of the platform's resources are put together from short words: a type (rg, kv, log), a role (platform, apps), a network mode (ext, hyb) or a word such as portal, demo, entra or plan. If the name of an environment in the role convention, or a token, is one of those words, a name could be read two ways, repeat a word or equal another name (platform-plan, the plan of the platform environment, would equal an environment called plan). So the platform refuses those words. prod, nonprod and saf are never refused, and platform is allowed only as the name of the platform environment. An environment in the legacy convention is exempt: its name is already in the names of its resources in the cloud, and those can't change.",
      cs: "Názvy prostředků platformy se skládají z krátkých slov: typ (rg, kv, log), role (platform, apps), síťový režim (ext, hyb) nebo slovo jako portal, demo, entra či plan. Kdyby některé z nich byl název prostředí v konvenci role nebo token, dal by se název číst dvojím způsobem, zopakoval by slovo nebo by se rovnal jinému názvu (platform-plan, plán platformního prostředí, by se rovnal prostředí jménem plan). Platforma tahle slova proto odmítá. prod, nonprod a saf se neodmítají nikdy a platform je dovolené jen jako název platformního prostředí. Prostředí ve staré konvenci (legacy) se nekontroluje: jeho název už je v názvech jeho prostředků v cloudu a ty se měnit nedají.",
    },
    fix: {
      en: "Choose another word: test, dev, host or east. The whole list is $defs.refusedWords in the instance schema.",
      cs: "Vyber jiné slovo: test, dev, host nebo east. Celý seznam je $defs.refusedWords ve schématu instance.",
    },
    prompt: {
      en: "In instance.yaml, replace the word the message names (the name of an environment in the role convention, or an azureNames.token) with another that is 2 to 8 lower-case letters and digits, starts with a letter and is none of the refused words (config/schema/instance.schema.json, $defs.refusedWords). If it is the name or token of an environment that exists on the target branch, don't change it: tell the user. Change nothing else.",
      cs: "V instance.yaml nahraď slovo ze zprávy (název prostředí v konvenci role nebo azureNames.token) jiným, které má 2 až 8 malých písmen a číslic, začíná písmenem a není žádným z odmítnutých slov (config/schema/instance.schema.json, $defs.refusedWords). Pokud jde o název nebo token prostředí, které existuje na cílové větvi, neměň ho: řekni to uživateli. Nic jiného neměň.",
    },
  },
  "prefix-refused-word": {
    title: { en: "The instance prefix is a word that cloud resource names already contain (warning)", cs: "Prefix instance je slovo, které názvy v cloudu už obsahují (upozornění)" },
    text: {
      en: "Every name of the platform's resources starts from the instance prefix, and the names are put together from short words too: a type (rg, kv, log), a role (platform, apps), a network mode or a word such as portal, demo, entra or plan. A prefix that is one of those words can make a name read two ways or repeat a word, so a new instance must not use one: the onboarding refuses it before the first bootstrap. This is only a warning here, because an instance that is already running keeps its prefix (it is in the names of everything in the cloud and can't change).",
      cs: "Každý název prostředku platformy vychází z prefixu instance a skládá se i z krátkých slov: typ (rg, kv, log), role (platform, apps), síťový režim nebo slovo jako portal, demo, entra či plan. Prefix, který je jedním z nich, může způsobit, že se název dá číst dvojím způsobem nebo zopakuje slovo, proto ho nová instance nesmí mít: onboarding ho před prvním bootstrapem odmítne. Tady je to jen upozornění, protože už běžící instance si prefix ponechává (je v názvech všeho v cloudu a změnit se nedá).",
    },
    fix: {
      en: "For a new instance, choose another prefix, such as the short name of your company. For a running instance, leave it as it is.",
      cs: "U nové instance vyber jiný prefix, třeba zkratku názvu firmy. U běžící instance ho nech, jak je.",
    },
    prompt: {
      en: "naming.prefix in instance.yaml is one of the refused words (config/schema/instance.schema.json, $defs.refusedWords). If the instance has not been bootstrapped yet (no bootstrap deployment exists), replace it with another prefix of 2 to 8 lower-case letters and digits that starts with a letter. If it is running, don't change it: tell the user the warning is expected. Change nothing else.",
      cs: "naming.prefix v instance.yaml je jedno z odmítnutých slov (config/schema/instance.schema.json, $defs.refusedWords). Pokud instance ještě nebyla bootstrapována (žádný bootstrap deployment neexistuje), nahraď ho jiným prefixem o 2 až 8 malých písmenech a číslicích, který začíná písmenem. Pokud běží, neměň ho: řekni uživateli, že upozornění je očekávané. Nic jiného neměň.",
    },
  },
  "environment-naming-new-role": {
    title: { en: "A new environment's names in the cloud follow the role convention", cs: "Názvy nového prostředí v cloudu se řídí konvencí role" },
    text: {
      en: "An environment that this change adds has no history, so the names of its resources carry its role and a token (rg-contoso-apps-test). The older convention, with the environment's own name in them, is only for environments that existed before the role convention did: they keep every name they have.",
      cs: "Prostředí, které tahle změna přidává, nemá minulost, takže názvy jeho prostředků obsahují jeho roli a token (rg-contoso-apps-test). Starší konvence, s vlastním názvem prostředí v názvech, platí jen pro prostředí, která existovala před konvencí role: ta si nechávají všechny své názvy.",
    },
    fix: {
      en: "Add azureNames: { convention: role, token: <the environment's name> } to the new environment. The token is usually its name.",
      cs: "Přidej novému prostředí azureNames: { convention: role, token: <název prostředí> }. Token je obvykle jeho název.",
    },
    prompt: {
      en: "In instance.yaml, add azureNames { convention: role, token: <the environment's name> } to the new environment the message names. Change nothing else.",
      cs: "V instance.yaml přidej novému prostředí ze zprávy azureNames { convention: role, token: <název prostředí> }. Nic jiného neměň.",
    },
  },
  "environment-naming-fixed": {
    title: { en: "An environment's names in the cloud never change", cs: "Názvy prostředí v cloudu se nikdy nemění" },
    text: {
      en: "The convention, the token and the role (platform or apps) of an environment are part of the name of every resource it has in the cloud. If they changed, the platform would create new, empty resources under the new names, and the old ones, with the apps' data, would stay behind unmanaged. So they are set when the environment is added and never change. The one exception is a warning, not this error: an environment that was never set up may go from the legacy to the role convention.",
      cs: "Konvence, token a role (platform nebo apps) prostředí jsou součástí názvu každého jeho prostředku v cloudu. Kdyby se změnily, platforma by pod novými názvy založila nové, prázdné prostředky a ty staré, s daty aplikací, by zůstaly bez správy. Proto se nastaví při přidání prostředí a nikdy se nemění. Jedinou výjimkou je upozornění, ne tahle chyba: prostředí, které se nikdy nenastavilo, může přejít z konvence legacy na konvenci role.",
    },
    fix: {
      en: "Keep the environment's azureNames and network modes as they are on the target branch (no azureNames means the legacy convention). To get other names, add a new environment.",
      cs: "Nech azureNames a síťové režimy prostředí tak, jak jsou na cílové větvi (bez azureNames platí konvence legacy). Chceš-li jiné názvy, přidej nové prostředí.",
    },
    prompt: {
      en: "In instance.yaml, restore azureNames of the environment the message names, and its networkModes if the message says the role changed, to their values on the target branch (remove azureNames if the target branch has none). Change nothing else.",
      cs: "V instance.yaml vrať azureNames prostředí ze zprávy, a jeho networkModes, pokud zpráva říká, že se změnila role, na hodnoty z cílové větve (azureNames odstraň, pokud je cílová větev nemá). Nic jiného neměň.",
    },
  },
  "environment-naming-legacy-to-role": {
    title: { en: "An environment goes from the legacy to the role convention: only right if it was never set up", cs: "Prostředí přechází z konvence legacy na konvenci role: správně jen pokud se nikdy nenastavilo" },
    text: {
      en: "This change gives an environment the role convention, which changes every name of its resources in the cloud. That is right only while the environment was never set up (bootstrapped): then nothing exists under the old names. This check can't see the cloud, so it only warns. If the environment is already set up, the bootstrap and the platform pipeline refuse the change, because the old resources would not be renamed: new ones would be created beside them. This is a warning: nothing fails.",
      cs: "Tahle změna dává prostředí konvenci role, což změní každý název jeho prostředků v cloudu. Je to v pořádku jen tehdy, když se prostředí nikdy nenastavilo (bootstrap): pak pod starými názvy nic neexistuje. Tahle kontrola cloud nevidí, takže jen upozorňuje. Pokud je prostředí už nastavené, bootstrap i platformní pipeline změnu odmítnou, protože staré prostředky by se nepřejmenovaly: vedle nich by vznikly nové. Je to jen upozornění, nic neselže.",
    },
    fix: {
      en: "If the environment was bootstrapped, remove azureNames again, so it keeps the legacy convention. If it was never set up, keep the change.",
      cs: "Pokud se prostředí už nastavilo (bootstrap), azureNames zase odstraň, aby si ponechalo konvenci legacy. Pokud se nikdy nenastavilo, změnu nech.",
    },
    prompt: {
      en: "Ask the user whether the environment the message names was ever bootstrapped (instance.sh bootstrap, or a deployment record bootstrap-<prefix>-<name> in its subscription). If it was, remove its azureNames from instance.yaml; if it wasn't, change nothing.",
      cs: "Zeptej se uživatele, jestli se prostředí ze zprávy někdy nastavovalo (instance.sh bootstrap, nebo záznam nasazení bootstrap-<prefix>-<název> v jeho předplatném). Pokud ano, odstraň jeho azureNames z instance.yaml; pokud ne, nic neměň.",
    },
  },
  "demo-environment-hosts-apps": {
    title: { en: "The hosted demo can't run in the platform environment", cs: "Hostované demo nemůže běžet v platformním prostředí" },
    text: {
      en: "The hosted demo is a Container App with its own address through Front Door, and it needs the External-only mode on the managed network. The platform environment offers no network mode, because it hosts no app. So the demo runs in an environment that hosts apps (demo.environment), never in the platform environment. Without demo.environment it runs in the portal's host, which is the platform environment here.",
      cs: "Hostované demo je Container App s vlastní adresou přes Front Door a potřebuje režim External-only na spravované síti. Platformní prostředí žádný síťový režim nenabízí, protože neprovozuje žádnou aplikaci. Demo proto běží v prostředí, které aplikace provozuje (demo.environment), nikdy v platformním prostředí. Bez demo.environment běží v hostiteli portálu, což je tady platformní prostředí.",
    },
    fix: {
      en: "Set demo.environment to an environment with apps that has the External-only mode on the managed network, or turn the demo off.",
      cs: "Nastav demo.environment na prostředí s aplikacemi, které má režim External-only na spravované síti, nebo demo vypni.",
    },
    prompt: {
      en: "In instance.yaml, set demo.environment to an environment that has networkModes.externalOnly with network managed (an environment with apps), or set demo.enabled to false. Ask the user which. Change nothing else.",
      cs: "V instance.yaml nastav demo.environment na prostředí, které má networkModes.externalOnly se sítí managed (prostředí s aplikacemi), nebo nastav demo.enabled na false. Zeptej se uživatele, co chce. Nic jiného neměň.",
    },
  },
  "github-promotion-level": {
    title: { en: "A promotion chain is longer than a GitHub instance runs", cs: "Řetěz povyšování je delší, než instance na GitHubu zvládne" },
    text: {
      en: "An environment's level is its place in the promotion chain: an environment without promoteFrom is level 1, one promoted from a level-1 environment is level 2, and so on. On a GitHub instance the platform's provisioning and delivery workflows have one job for each of four levels, the same for every instance, so an environment at level 5 or more would have no job to run in.",
      cs: "Úroveň prostředí je jeho místo v řetězu povyšování: prostředí bez promoteFrom má úroveň 1, prostředí povyšované z prostředí úrovně 1 má úroveň 2 a tak dál. Na instanci na GitHubu mají workflowy platformy pro provisioning a nasazování jeden job pro každou ze čtyř úrovní, pro všechny instance stejné, takže prostředí na úrovni 5 a výš by nemělo kde běžet.",
    },
    fix: {
      en: "Make the chain at most four environments long: promote the environment from one nearer the start of the chain (its promoteFrom), or leave out an environment in between.",
      cs: "Zkrať řetěz nejvýš na čtyři prostředí: povyšuj prostředí z prostředí blíž začátku řetězu (jeho promoteFrom), nebo vynech některé prostředí mezi nimi.",
    },
    prompt: {
      en: "In instance.yaml, the promotion chain that the finding names is longer than four environments, which a GitHub instance can't run. Propose a shorter chain to the user (which environment promotes from which, at most four in a row) and change the promoteFrom of the environment they choose. Change nothing else.",
      cs: "V instance.yaml je řetěz povyšování, který nález jmenuje, delší než čtyři prostředí, a to instance na GitHubu neumí spustit. Navrhni uživateli kratší řetěz (které prostředí se povyšuje z kterého, nejvýš čtyři za sebou) a změň promoteFrom u prostředí, které vybere. Nic jiného neměň.",
    },
  },
  "github-app-environments": {
    title: { en: "More than 20 environments host apps on a GitHub instance", cs: "Na instanci na GitHubu provozuje aplikace víc než 20 prostředí" },
    text: {
      en: "The identity that creates the apps' sign-in registrations takes one credential for each environment that hosts apps, and an identity holds at most 20. So a GitHub instance has at most 20 environments that host apps; the platform environment, which hosts none, doesn't count.",
      cs: "Identita, která aplikacím zakládá registrace pro přihlášení, potřebuje jedno pověření pro každé prostředí s aplikacemi, a jedna identita jich unese nejvýš 20. Instance na GitHubu proto má nejvýš 20 prostředí s aplikacemi; platformní prostředí, které žádné aplikace nemá, se nepočítá.",
    },
    fix: {
      en: "Keep at most 20 environments that host apps: remove the environment the finding names, or put its apps in an environment the instance already has.",
      cs: "Nech nejvýš 20 prostředí s aplikacemi: odeber prostředí, které nález jmenuje, nebo jeho aplikace dej do prostředí, které instance už má.",
    },
    prompt: {
      en: "In instance.yaml, more than 20 environments host apps, which a GitHub instance can't run. Ask the user which environment to remove or merge into another, and change only that. Change nothing else.",
      cs: "V instance.yaml provozuje aplikace víc než 20 prostředí, a to instance na GitHubu neumí. Zeptej se uživatele, které prostředí odebrat nebo sloučit s jiným, a změň jen to. Nic jiného neměň.",
    },
  },
  "github-codespaces-host": {
    title: { en: "Development in the browser is turned on for a GHE.com host", cs: "Vývoj v prohlížeči je zapnutý pro hostitele GHE.com" },
    text: {
      en: "With scm.github.codespaces the portal offers \"Open in the browser\" on each app's page: a link that opens a codespace of the app's repository. GitHub documents that link (codespaces.new) for github.com only. This instance runs on a GHE.com host (scm.github.host), where GitHub documents no such link, so the portal can't offer it there.",
      cs: "Se scm.github.codespaces portál na stránce každé aplikace nabízí „Otevřít v prohlížeči“: odkaz, který otevře codespace repozitáře aplikace. GitHub ten odkaz (codespaces.new) popisuje jen pro github.com. Tahle instance běží na hostiteli GHE.com (scm.github.host), kde GitHub žádný takový odkaz nepopisuje, takže ho portál nabídnout nemůže.",
    },
    fix: {
      en: "Remove scm.github.codespaces, or set it to false. Owners then develop on their own computers, with the same dev container the starters carry.",
      cs: "Odeber scm.github.codespaces, nebo ho nastav na false. Vlastníci aplikací pak vyvíjejí na svých počítačích, se stejným vývojovým kontejnerem, jaký mají startovací šablony.",
    },
    prompt: {
      en: "In instance.yaml, remove the key scm.github.codespaces (the instance's host is a GHE.com host, where the portal can't offer \"Open in the browser\"). Change nothing else.",
      cs: "V instance.yaml odeber klíč scm.github.codespaces (hostitel instance je GHE.com, kde portál „Otevřít v prohlížeči“ nabídnout nemůže). Nic jiného neměň.",
    },
  },
};

/**
 * Failures of the provisioning pipeline (ADR-0064, backlog US04.10, US04.11): a stable code per
 * failure an app owner or the platform team can act on, and PE001 for every other one. The pipeline
 * writes only the code into the app's status file (never the cloud's error text); the portal, the
 * run's report and the failure catalogue show these texts. Codes are never renumbered or reused: a
 * code that is no longer reported keeps its entry.
 *
 * Unlike a check, a failure has no prompt for an AI agent: the platform team fixes it in the cloud or
 * in platform-config, following a runbook, not in an app's repository. `runbook` names the core
 * runbook (docs/runbooks/<name>.md) when there is one. Which errors map to which code:
 * provisioning/failure-code.ts and the pipeline scripts (prov_failure); every mapped cloud error
 * code was seen in a sandbox run or is documented by Microsoft (hard rule 8).
 */
export interface ProvisioningFailureExplanation {
  /** The problem as a short statement. */
  title: LocalizedText;
  /** What happened and why, in one to three sentences. */
  text: LocalizedText;
  /** What happens next and who acts. */
  fix: LocalizedText;
  /** The core runbook the platform team follows (its file name in docs/runbooks, without .md). */
  runbook?: string;
}

/** The provisioning failure codes, in catalogue order. PE001 is the generic code (see the run's log). */
export const PROVISIONING_FAILURE_IDS = ["PE001", "PE002", "PE003", "PE004", "PE005", "PE006", "PE007", "PE008", "PE009", "PE010"] as const;
export type ProvisioningFailureId = (typeof PROVISIONING_FAILURE_IDS)[number];
/** The code of a failure no other code describes. */
export const UNKNOWN_PROVISIONING_FAILURE: ProvisioningFailureId = "PE001";

export const PROVISIONING_FAILURES: Readonly<Record<ProvisioningFailureId, ProvisioningFailureExplanation>> = {
  PE001: {
    title: { en: "Setting up the app stopped for a reason the platform doesn't recognise", cs: "Nastavení aplikace se zastavilo z důvodu, který platforma nezná" },
    text: {
      en: "A step of the setup run failed, and its error isn't one the platform knows how to explain. The other apps of the run weren't affected.",
      cs: "Krok nastavovacího běhu selhal a jeho chyba není z těch, které platforma umí vysvětlit. Ostatních aplikací v běhu se to nedotklo.",
    },
    fix: {
      en: "The platform team reads the run's log, which shows the step's error, and removes the cause. The step runs again in the next setup run.",
      cs: "Platform tým si přečte log běhu, kde je chyba kroku vidět, a příčinu odstraní. Krok se spustí znovu při příštím nastavování.",
    },
  },
  PE002: {
    title: { en: "The app's definition doesn't pass the platform's checks", cs: "Definice aplikace neprošla kontrolami platformy" },
    text: {
      en: "The setup run first checks every app definition (apps/<slug>/app.yaml in platform-config). This one has a problem, so nothing was set up for the app in this run. Usually a newer platform version checks something the definition doesn't meet yet.",
      cs: "Nastavovací běh nejdřív zkontroluje každou definici aplikace (apps/<slug>/app.yaml v platform-config). Tahle má problém, takže se pro aplikaci v tomto běhu nic nenastavilo. Většinou novější verze platformy kontroluje něco, co definice ještě nesplňuje.",
    },
    fix: {
      en: "The platform team runs `platform validate app apps/<slug>/app.yaml --instance instance.yaml` in platform-config and fixes the definition through a pull request. Its merge starts the next setup run.",
      cs: "Platform tým spustí v platform-config `platform validate app apps/<slug>/app.yaml --instance instance.yaml` a definici opraví přes pull request. Jeho sloučení spustí další nastavování.",
    },
  },
  PE003: {
    title: { en: "The platform couldn't read the app's current state", cs: "Platforma nemohla zjistit, v jakém stavu aplikace je" },
    text: {
      en: "Before it changes anything, the setup run reads what exists for every app in each environment. For this app the read failed in this environment, so none of its steps ran there and nothing was changed.",
      cs: "Než cokoli změní, nastavovací běh zjistí, co pro každou aplikaci v každém prostředí existuje. U téhle aplikace se to v tomto prostředí nepovedlo, takže tam neproběhl žádný z jejích kroků a nic se nezměnilo.",
    },
    fix: {
      en: "Usually a passing problem in the cloud: the next setup run reads it again. If it keeps failing, the platform team reads the log of that environment's plan job.",
      cs: "Většinou jde o přechodný problém v cloudu a příští nastavování to zjistí znovu. Pokud to selhává opakovaně, platform tým si přečte log plánovací úlohy toho prostředí.",
    },
  },
  PE004: {
    title: { en: "The cloud was still busy after several tries", cs: "Cloud byl i po několika pokusech pořád zaneprázdněný" },
    text: {
      en: "Some steps meet delays that pass on their own: new permissions take a few minutes to reach every part of the cloud, and two changes can't run on the same shared resource at once. The platform waits and tries again a few times, but this delay lasted longer than its tries.",
      cs: "Některé kroky narazí na zdržení, které samo přejde: nová oprávnění se do všech částí cloudu dostanou až za pár minut a dvě změny nemůžou běžet na stejném sdíleném prostředku najednou. Platforma počká a několikrát to zkusí znovu, tohle zdržení ale trvalo déle než její pokusy.",
    },
    fix: {
      en: "Nothing needs fixing: the next setup run tries again, and the platform team can start one at any time. If it fails the same way twice in a row, the platform team reads the run's log.",
      cs: "Není co opravovat: příští nastavování to zkusí znovu a platform tým ho může spustit kdykoli. Pokud to selže stejně dvakrát za sebou, platform tým si přečte log běhu.",
    },
  },
  PE005: {
    title: { en: "The cloud has no room for a requested size right now", cs: "Cloud teď nemá místo pro požadovanou velikost" },
    text: {
      en: "The cloud region refused a size the app asks for, such as the size of its database, because it has no capacity for it at the moment or doesn't offer it here. The app's setup itself is in order.",
      cs: "Cloudová oblast odmítla velikost, o kterou aplikace žádá, třeba velikost její databáze, protože na ni teď nemá kapacitu nebo ji tady nenabízí. Samotné nastavení aplikace je v pořádku.",
    },
    fix: {
      en: "The next setup run tries again; capacity often comes back within hours or days. If it doesn't, the platform team changes the size or the kind of database in the app's definition, or asks the cloud provider for capacity.",
      cs: "Příští nastavování to zkusí znovu; kapacita se často vrátí během hodin nebo dnů. Pokud ne, platform tým změní v definici aplikace velikost nebo druh databáze, případně požádá poskytovatele cloudu o kapacitu.",
    },
  },
  PE006: {
    title: { en: "The platform lacks a permission it needs", cs: "Platformě chybí oprávnění, které potřebuje" },
    text: {
      en: "The cloud refused an action of the identity the setup run works with. Its permissions are set once per environment when the platform is installed: someone may have changed them, or a newer platform version needs one it doesn't have yet. The same refusal can mean that a cloud service the app needs isn't switched on for the environment.",
      cs: "Cloud odmítl akci identity, se kterou nastavovací běh pracuje. Její oprávnění se nastavují jednou pro každé prostředí při instalaci platformy: někdo je mohl změnit, nebo novější verze platformy potřebuje oprávnění, které ještě nemá. Stejné odmítnutí může znamenat i to, že služba cloudu, kterou aplikace potřebuje, není pro prostředí zapnutá.",
    },
    fix: {
      en: "The platform team finds the refused action in the run's log and compares the identity's roles with the ones the platform's bootstrap gives. It never widens a role beyond what the platform asks for.",
      cs: "Platform tým najde odmítnutou akci v logu běhu a porovná role identity s těmi, které dává bootstrap platformy. Roli nikdy nerozšiřuje nad to, co platforma žádá.",
    },
    runbook: "onboard-instance",
  },
  PE007: {
    title: { en: "A rule of your organisation's cloud refused a resource", cs: "Pravidlo cloudu tvé organizace odmítlo prostředek" },
    text: {
      en: "Your organisation's cloud has a policy that refused a resource the app needs, for example its region, a size or a setting the policy doesn't allow. The people who run the organisation's cloud set these policies, not the platform.",
      cs: "Cloud tvé organizace má pravidlo (policy), které odmítlo prostředek, jejž aplikace potřebuje, například oblast, velikost nebo nastavení, které pravidlo nedovoluje. Taková pravidla nastavují lidé, kteří spravují cloud organizace, ne platforma.",
    },
    fix: {
      en: "The platform team finds the policy in the run's log and agrees an exception with its owners, or changes the platform's settings so the resource meets it. The next setup run then goes on.",
      cs: "Platform tým najde pravidlo v logu běhu a s jeho správci se dohodne na výjimce, nebo upraví nastavení platformy tak, aby mu prostředek vyhověl. Příští nastavování pak pokračuje.",
    },
  },
  PE008: {
    title: { en: "The platform may not change the app's sign-in registration", cs: "Platforma nesmí měnit registraci aplikace pro přihlášení" },
    text: {
      en: "The company directory refused a change to the app's sign-in registration, also when the platform tried again. The platform may change only the registrations it owns: someone made this one by hand or changed its owners, or the platform's permissions in the directory are missing.",
      cs: "Firemní adresář odmítl změnu registrace aplikace pro přihlášení, i když to platforma zkusila znovu. Platforma smí měnit jen registrace, které vlastní: tuhle někdo vytvořil ručně nebo změnil její vlastníky, nebo platformě v adresáři chybí oprávnění.",
    },
    fix: {
      en: "The platform team makes the platform's directory identity an owner of the registration again, or the identity team restores the directory permissions the platform was given when it was installed. What already works doesn't change meanwhile.",
      cs: "Platform tým vrátí identitě platformy v adresáři vlastnictví registrace, nebo tým identit obnoví oprávnění v adresáři, která platforma dostala při instalaci. Co už funguje, se mezitím nemění.",
    },
    runbook: "onboard-instance",
  },
  PE009: {
    title: { en: "The name of the app's vault is still held by a deleted vault", cs: "Název trezoru aplikace pořád drží smazaný trezor" },
    text: {
      en: "Every app gets a vault for its secrets, with a name that is unique worldwide. A vault with this name was deleted, and a deleted vault keeps its name for 7 to 90 days so that it can be recovered, so a new one can't be created under it. This can happen after an app's resources were deleted.",
      cs: "Každá aplikace dostane trezor na tajné hodnoty s názvem, který je jedinečný na celém světě. Trezor s tímto názvem byl smazán a smazaný trezor si název drží 7 až 90 dní, aby se dal obnovit, takže pod ním nový vytvořit nejde. Může se to stát poté, co byly prostředky aplikace smazány.",
    },
    fix: {
      en: "The platform team follows the runbook: it recovers the old vault or purges it, or, when the app is gone in every environment, raises generation in apps/<slug>/app.yaml through a pull request, which gives the app new names for its vault, registry, databases and storage everywhere. The next setup run then goes on.",
      cs: "Platform tým postupuje podle runbooku: starý trezor obnoví nebo trvale smaže, nebo, když už aplikace není v žádném prostředí, zvýší přes pull request generation v apps/<slug>/app.yaml, čímž aplikace dostane nové názvy trezoru, registru, databází i úložiště ve všech prostředích. Příští nastavování pak pokračuje.",
    },
    runbook: "key-vault-name-clash",
  },
  PE010: {
    title: {
      en: "A permission left over from the app's deleted resources blocks its setup",
      cs: "Nastavení aplikace blokuje oprávnění, které zůstalo po jejích smazaných prostředcích",
    },
    text: {
      en: "The app's resources in this environment were deleted outside the platform and are being set up again. A permission the old resources had on a shared part of the platform is still there under the same name, and the cloud doesn't let the new ones take it over. Other apps aren't affected.",
      cs: "Prostředky aplikace v tomto prostředí někdo smazal mimo platformu a teď se nastavují znovu. Oprávnění, které staré prostředky měly ke sdílené části platformy, pořád existuje pod stejným názvem a cloud nedovolí, aby ho převzaly nové. Ostatních aplikací se to netýká.",
    },
    fix: {
      en: "The platform removes such a leftover by itself when its own records prove it belonged to the app, and sets the app up again. This one it couldn't prove, so the platform team checks it as the runbook shows and deletes it by hand. The next setup run then goes on.",
      cs: "Takový pozůstatek platforma odstraní sama, když z vlastních záznamů dokáže, že patřil téhle aplikaci, a aplikaci nastaví znovu. U tohohle to dokázat nešlo, takže ho platform tým podle runbooku zkontroluje a smaže ručně. Příští nastavování pak pokračuje.",
    },
    runbook: "app-resource-group-deleted",
  },
};

/** The explanation of a provisioning failure code (ADR-0064), or undefined for a code this version doesn't know. */
export function explainProvisioningFailure(code: string): ProvisioningFailureExplanation | undefined {
  return (PROVISIONING_FAILURE_IDS as readonly string[]).includes(code) ? PROVISIONING_FAILURES[code as ProvisioningFailureId] : undefined;
}

/**
 * Whether a value has the shape of a failure code (PE and three digits). A code of a newer pipeline
 * that this version's catalogue doesn't know has the shape too: show it, with PE001's text.
 */
export function isProvisioningFailureCode(code: unknown): code is string {
  return typeof code === "string" && /^PE[0-9]{3}$/.test(code);
}

/**
 * The explanation of a rule ID (an alias resolves to the current rule), a pipeline check, a check of an app definition or of the
 * instance. For a public website (`kind` website, ADR-0080) a rule's website text replaces the app's where it has one.
 */
export function explainCheck(id: string, kind: CheckKind = "app"): CheckExplanation | undefined {
  const e = baseExplanation(id);
  if (!e || kind !== "website" || !e.website) return e;
  return { ...e, ...e.website };
}

function baseExplanation(id: string): CheckExplanation | undefined {
  if ((PIPELINE_CHECK_IDS as readonly string[]).includes(id)) return PIPELINE_EXPLANATIONS[id as PipelineCheckId];
  if ((DEFINITION_CHECK_IDS as readonly string[]).includes(id)) return DEFINITION_EXPLANATIONS[id as DefinitionCheckId];
  if ((INSTANCE_CHECK_IDS as readonly string[]).includes(id)) return INSTANCE_EXPLANATIONS[id as InstanceCheckId];
  const current = canonicalRuleId(id);
  return current !== undefined && Object.hasOwn(RULE_EXPLANATIONS, current) ? RULE_EXPLANATIONS[current] : undefined;
}

/** The check that explains a public website's failed publish (ADR-0080, amended 2026-11-30), from the reason its publish job wrote. */
export type WebsiteFailure = "secret" | "notReady" | "content" | "other";
export function websiteFailureCheck(reason: WebsiteFailure | undefined): PipelineCheckId {
  return reason === "secret" ? "website-secret" : reason === "notReady" ? "website-not-ready" : reason === "content" ? "website-content" : "website-publish";
}

/** What the portal (or anything else) knows about a failed check, to put around a rule's prompt. */
export interface PromptContext {
  /** The app's name or slug. */
  app?: string;
  /** A public website (ADR-0080): the website's texts, no environment, no CHANGELOG.md. Default app. */
  kind?: CheckKind;
  /** The environment the check failed for (never named for a website). */
  environment?: string;
  /** A path in the app repository, as the check reported it. */
  file?: string;
  line?: number;
  /** Every place the check found it (at most 10 are named); instead of `file` and `line` when there are several. */
  places?: { file: string; line?: number }[];
  /** The pipeline run. */
  runUrl?: string;
  /** Facts the check results give (a few lines, such as the vulnerabilities that block production). */
  details?: string[];
}

/** One line of untrusted text for a prompt: no control, format or line characters, no backticks, bounded. */
function plain(value: string, max: number): string {
  const clean = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029`]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const PROMPT_TEXT = {
  en: {
    failed: (title: string, id: string, who: string) => `The platform's check "${title}" (${id}) failed${who}`,
    inEnv: (app: string, env: string) => `${app ? ` for ${app}` : ""}${env ? ` in ${env}` : ""}`,
    inWebsite: (app: string) => (app ? ` for the website ${app}` : ""),
    where: (file: string, line: number | undefined) => ` (${file}${line ? `, line ${line}` : ""})`,
    run: (url: string) => `Run: ${url}`,
    details: "Details:",
    tail: "When you're done, run `platform check`, fix anything it still reports, update CHANGELOG.md and commit the fix.",
    tailWebsite: "When you're done, run `platform check`, fix anything it still reports and commit the fix with a clear message: the website's page in the portal shows it.",
    tailDefinition: "When you're done, run `platform validate app apps/<slug>/app.yaml --instance instance.yaml` in platform-config and fix anything it still reports.",
    tailInstance: "When you're done, run `platform validate instance instance.yaml --base <target branch>` in platform-config and fix anything it still reports.",
    tailArchive: "When you're done, run `platform validate archive . --base <target branch>` in platform-config and fix anything it still reports.",
  },
  cs: {
    failed: (title: string, id: string, who: string) => `Kontrola platformy „${title}“ (${id}) selhala${who}`,
    inEnv: (app: string, env: string) => `${app ? ` u aplikace ${app}` : ""}${env ? ` v prostředí ${env}` : ""}`,
    inWebsite: (app: string) => (app ? ` u webu ${app}` : ""),
    where: (file: string, line: number | undefined) => ` (${file}${line ? `, řádek ${line}` : ""})`,
    run: (url: string) => `Běh: ${url}`,
    details: "Podrobnosti:",
    tail: "Až skončíš, spusť `platform check`, oprav všechno, co ještě ohlásí, doplň CHANGELOG.md a commitni opravu.",
    tailWebsite: "Až skončíš, spusť `platform check`, oprav všechno, co ještě ohlásí, a commitni opravu se srozumitelnou zprávou: ukazuje ji stránka webu v portálu.",
    tailDefinition: "Až skončíš, spusť v platform-config `platform validate app apps/<slug>/app.yaml --instance instance.yaml` a oprav všechno, co ještě ohlásí.",
    tailInstance: "Až skončíš, spusť v platform-config `platform validate instance instance.yaml --base <cílová větev>` a oprav všechno, co ještě ohlásí.",
    tailArchive: "Až skončíš, spusť v platform-config `platform validate archive . --base <cílová větev>` a oprav všechno, co ještě ohlásí.",
  },
} as const;

/**
 * The prompt for the developer's AI agent for a failed check: what failed and where, what the check
 * found, what to do, and the usual finish (`platform check`, CHANGELOG.md for an app, commit). undefined for an
 * ID the catalogue doesn't know. Every value of `ctx` is shortened and stripped of line breaks and
 * backticks: file names come from the app's own repository.
 */
export function checkAiPrompt(id: string, lang: ExplanationLanguage, ctx: PromptContext = {}): string | undefined {
  const website = ctx.kind === "website";
  const e = explainCheck(id, ctx.kind);
  if (!e) return undefined;
  const x = PROMPT_TEXT[lang];
  const shown = canonicalRuleId(id) ?? id;
  const app = ctx.app ? plain(ctx.app, 80) : "";
  const who = website ? x.inWebsite(app) : x.inEnv(app, ctx.environment ? plain(ctx.environment, 40) : "");
  const places = (ctx.places ?? (ctx.file ? [{ file: ctx.file, ...(ctx.line !== undefined ? { line: ctx.line } : {}) }] : [])).slice(0, 10).map((p) => ({ file: plain(p.file, 200), line: p.line })).filter((p) => p.file !== "");
  const first = places[0];
  const where = places.length === 1 && first ? x.where(first.file, first.line) : places.length > 1 ? ` (${places.map((p) => `${p.file}${p.line ? `:${p.line}` : ""}`).join(", ")})` : "";
  const lines = [
    `${x.failed(e.title[lang], shown, who)}${where}.`,
    e.text[lang],
    e.prompt[lang],
    ...(ctx.details && ctx.details.length > 0 ? [x.details, ...ctx.details.slice(0, 10).map((d) => `- ${plain(d, 200)}`)] : []),
    ...(ctx.runUrl && /^https:\/\/[^\s`]{1,500}$/.test(ctx.runUrl) ? [x.run(ctx.runUrl)] : []),
    id === "deleted-archive"
      ? x.tailArchive
      : (DEFINITION_CHECK_IDS as readonly string[]).includes(id)
        ? x.tailDefinition
        : (INSTANCE_CHECK_IDS as readonly string[]).includes(id)
          ? x.tailInstance
          : website
            ? x.tailWebsite
            : x.tail,
  ];
  return lines.join("\n");
}
