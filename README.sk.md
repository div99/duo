# DUO

[English](README.md) | **Slovensky**

**Jeden chat pre Claude Code a Codex.** Ikonou vyberieš, komu píšeš. Jeden agent navrhne riešenie, druhý ho posúdi, sporné body spolu prediskutujú – a ty rozhodneš. Potom jeden implementuje, druhý urobí code review a nálezy sa opravia.

Lokálna webová aplikácia pre macOS. Bez API kľúčov (používa prihlásenie cez predplatné oboch CLI), bez závislostí, beží iba na `127.0.0.1`.

![Diskusia a rozhodnutie](docs/sk-decision-desktop-light.png)

<p>
  <img src="docs/sk-question-desktop-dark.png" width="64%" alt="Tmavý režim – otázka implementujúceho">
  <img src="docs/sk-done-mobile-light.png" width="26%" alt="Mobilné zobrazenie">
</p>

## Vlastnosti

- **Dvaja agenti v jednom vlákne** – [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`) a [Codex CLI](https://github.com/openai/codex) (`codex`). Správu pošleš jednému alebo obom.
- **Najprv bežný chat** – správa agentovi je vždy obyčajný rozhovor. Spoluprácu spustíš tlačidlom **Dať posúdiť …** pod odpoveďou.
- **Vzájomné posúdenie** – posudzovateľ rozdelí pripomienky na body so stavom *zhoda* / *nezhoda*.
- **Automatická diskusia** – agenti riešia iba sporné body, najviac 3 kolá. Čo ostane otvorené, rozhodneš v prehľade.
- **Implementácia, code review, opravy** – druhý agent skontroluje `git diff`, implementujúci nálezy opraví, preskočí (s dôvodom) alebo sa ťa opýta.
- **Bezpečné práva** – upravovať súbory môže iba implementujúci agent, a to iba počas implementácie a opráv.
- **Živá aktivita** – vidíš, čo agent práve robí (číta súbor, spúšťa príkaz, upravuje súbor…), aj celý zoznam krokov.
- **Slovenčina a angličtina** – prepínač **SK | EN** v hornom paneli. Prepne rozhranie aj staršie správy a agenti odpovedajú v zvolenom jazyku. Predvolená je slovenčina.
- **Výber priečinka** cez okno macOS, tlačidlo **Nový chat**, **svetlý aj tmavý režim** (predvolený svetlý), ovládanie klávesnicou, mobilné zobrazenie.
- **História** sa ukladá do `data/state.json` v priečinku aplikácie a prežije obnovenie stránky aj reštart.

## Požiadavky

| | |
|---|---|
| Systém | macOS |
| Node.js | 18 alebo novší |
| Claude Code | príkaz `claude`, prihlásený cez predplatné |
| Codex CLI | príkaz `codex`, prihlásený príkazom `codex login` |

Žiadne npm balíky – iba štandardná knižnica Node.js. Font [Geist](https://vercel.com/font) (licencia SIL OFL 1.1) je priložený v `public/fonts/`.

## Spustenie

```bash
git clone https://github.com/divio1618/duo.git
cd duo
./start.command        # alebo: node server.js
```

Vo Finderi stačí dvojklik na `start.command`. DUO sa otvorí v prehliadači na adrese <http://127.0.0.1:4545>.

> [!NOTE]
> DUO spúšťa `claude` vždy cez tvoje predplatné. Ak máš nastavený aj `ANTHROPIC_API_KEY`, DUO ho programu `claude` jednoducho neodovzdá, takže neplatíš za API. Tvoj kľúč sa nijako nemení.

## Ako sa používa

1. Klikni na cestu v hornom paneli a vyber priečinok projektu (pravým klikom napíšeš cestu).
2. Vyber ikonou agenta (alebo oboch) a napíš, čo chceš. Správa je vždy bežný rozhovor – pri úlohe agent napíše návrh riešenia.
3. Pod poslednou odpoveďou agenta klikni na **Dať posúdiť Codexu** (alebo **Claudovi**). Druhý agent ako **posudzovateľ** vráti body so zhodou alebo nezhodou.
4. Ak sú sporné body, začne sa **diskusia** (najviac 3 kolá). Ak sa nedohodnú, rozhodneš každý bod sám.
5. Vyber, kto bude **implementovať**. Druhý agent sa prepne do roly **code reviewer**.
6. Implementujúci posúdi nálezy: *opraviť*, *preskočiť*, alebo *opýtať sa* – otázky sa ti zobrazia v chate.
7. Po opravách sa zobrazí **Hotovo**.

**Zadanie obom naraz:** obaja odpovedia nezávisle a pod každou odpoveďou je tlačidlo na posúdenie druhým agentom. Posudzovateľ pri tom zohľadní aj svoje vlastné riešenie.

Kým beží postup, tlačidlá na posúdenie sú skryté. Správa počas automatického kroku ho zastaví. Tlačidlo **Zastaviť** ukončí bežiaci proces. Tlačidlo **+** v hornom paneli začne nový chat (história sa vymaže).

| Fáza | Kto | Práva |
|---|---|---|
| Návrh | autor | iba čítanie |
| Posúdenie, diskusia | obaja | iba čítanie |
| Implementácia | implementujúci | čítanie a zápis |
| Code review | druhý agent | iba čítanie |
| Opravy | implementujúci | čítanie a zápis |

## Ako to funguje

```
prehliadač ──SSE / JSON──▶ server.js (127.0.0.1:4545) ──spawn──▶ claude -p --output-format stream-json …
                                │                         └────▶ codex exec --json --sandbox … [resume <id>]
                                └── data/state.json
```

- Server riadi celý postup, rozhranie ho iba zobrazuje (Server-Sent Events).
- Každý agent má vlastnú reláciu (`--resume` / `codex exec resume`), takže si pamätá kontext.
- Agenti končia odpoveď blokom ` ```duo ` s JSON (verdikt, body, nálezy, triedenie). DUO ho nezobrazuje ako text, ale ako tabuľku s čipmi. Pri neplatnom bloku pošle jednu opravnú výzvu.
- Zápis: `claude --permission-mode acceptEdits` alebo `codex --sandbox workspace-write` iba pre implementujúceho; ostatné roly majú `read-only` a zakázané nástroje na úpravy.
- Server prijíma iba požiadavky s pôvodom `127.0.0.1` / `localhost`.

## Štruktúra

```
duo/
├── server.js          HTTP server, spúšťanie CLI, riadenie postupu, šablóny výziev
├── public/
│   ├── index.html     rozhranie (CSS a JavaScript priamo v súbore)
│   ├── logo.svg       logo a favicon
│   ├── fonts/         Geist a Geist Mono
│   └── icons/         logá Clauda a Codexu
├── start.command      spustenie dvojklikom
├── test/
│   ├── run.js         testy servera a postupu
│   ├── ui.js          test v Chrome (svetlý/tmavý režim, 390 px, prepínač jazyka, konzola)
│   ├── shots.js       snímky obrazovky pre README (sk / en)
│   ├── fake-cli.js    náhrada za claude a codex
│   └── bin/           spúšťače náhradných CLI
└── docs/              snímky obrazovky pre README
```

## Testy

Testy používajú náhradné CLI, ktoré vypisujú vzorové JSON udalosti – nevolajú skutočné `claude` ani `codex` a nemenia žiadny tvoj projekt.

```bash
npm test          # server, postup, práva, diskusia, opravné výzvy, reštart
npm run test:ui   # Chrome headless: vzhľad, mobil, chyby v konzole
npm run shots     # nové snímky obrazovky do docs/ (slovenské aj anglické)
```

`test:ui` a `shots` potrebujú Google Chrome v `/Applications` (alebo cestu v premennej `CHROME`).

## Nastavenia cez prostredie

| Premenná | Predvolene | Význam |
|---|---|---|
| `DUO_PORT` | `4545` | port servera |
| `DUO_HOME` | `data/` v priečinku DUO | priečinok so stavom |
| `DUO_NO_OPEN` | – | neotvárať prehliadač pri štarte |

> [!WARNING]
> Implementujúci agent mení súbory v nastavenom priečinku. Používaj projekt pod gitom, aby si zmeny vedel skontrolovať a vrátiť.
