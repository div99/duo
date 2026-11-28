# DUO

[English](README.md) | **Slovensky**

**Jeden chat pre Claude Code aj Codex.** Jeden agent navrhne riešenie, druhý ho posúdi a ty rozhodneš. Potom jeden programuje a druhý po ňom skontroluje kód.

![Diskusia a rozhodnutie](docs/sk-decision-desktop-light.png)

<p>
  <img src="docs/sk-question-desktop-dark.png" width="64%" alt="Tmavý režim – otázka od implementujúceho agenta">
  <img src="docs/sk-done-mobile-light.png" width="26%" alt="Zobrazenie na mobile">
</p>

## Spustenie

Potrebuješ:

- macOS a Node.js 18 alebo novší
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) prihlásený cez predplatné (príkaz `claude`)
- [Codex CLI](https://github.com/openai/codex) prihlásený príkazom `codex login`

```bash
git clone https://github.com/div99/duo.git
cd duo
./start.command
```

DUO sa otvorí v prehliadači na <http://127.0.0.1:4545>. Nabudúce stačí vo Finderi dvakrát kliknúť na `start.command`. Nič ďalšie sa neinštaluje a API kľúče netreba.

### Appka v Docku (nepovinné)

```bash
./macos/build.sh
```

- Vznikne `DUO.app` s vlastným oknom. Potiahni ju do Docku.
- Terminál nepotrebuje. `Cmd+Q` ukončí appku aj server.
- Na zostavenie treba Apple Command Line Tools (`xcode-select --install`).
- Ak priečinok DUO presunieš, zostav appku znova.

## Ako sa používa

1. **Vyber projekt** – klikni na cestu hore.
2. **Napíš, čo chceš** – jednému agentovi alebo obom. Je to obyčajný chat.
3. **Implementuj, alebo daj posúdiť** – pod odpoveďou sú dve tlačidlá. **Implementovať** návrh rovno naprogramuje a kontrolu kódu si potom môžeš vyžiadať. **Dať posúdiť** ho pošle druhému agentovi a pokračuje sa takto:
4. **Rozhodni** – o sporných bodoch agenti najviac 3 kolá diskutujú. Ak sa nezhodnú, vyberieš ty alebo napíšeš vlastné riešenie.
5. **Vyber, kto bude programovať** – druhý skontroluje zmeny. Chyby sa opravia a opravy sa ešte raz overia. Ak sa programátor niečo opýta, DUO počká na tvoju odpoveď. Ak nezmení žiadny súbor, môžeš mu odpovedať a programovanie sa spustí znova.
6. **Komitni alebo vráť** – na konci si zmeny pozrieš a komitneš ich priamo z DUO (s pushom alebo bez neho), alebo ich vrátiš. Uvidíš tu aj nálezy, ktoré ostali otvorené.

Pri výbere programátora mu môžeš pripísať poznámku. Po **Hotovo** začnú agenti ďalšiu správu s čistou pamäťou, aby sa šetrili tokeny; na karte sa to dá vypnúť.

## Čo sa hodí vedieť

- **Právo meniť súbory dáva DUO iba tomu, kto programuje,** a iba počas programovania a opráv. Ak máš v nastaveniach Claude Code alebo v projekte vlastné povolenia, platia navyše.
- **Projekt maj v gite,** nech si zmeny vieš skontrolovať a vrátiť.
- **Zastaviť** sa dá kedykoľvek. Správa počas automatického kroku ho tiež zastaví. Zastavený postup dokončíš tlačidlom **Pokračovať**.
- **Doplnenie zadania:** keď DUO čaká alebo je postup zastavený, zaškrtni políčko nad písaním. Správu dostanú agenti v ďalších krokoch.
- **Testy:** v paneli Projekt nastav príkaz (napr. `npm test`). DUO ho spustí po programovaní a po opravách. Beží bez sandboxu, s tvojimi právami.
- **Tichý agent:** ak sa 10 minút neozve, vyberieš, či počkať, alebo ho zastaviť.
- **Vrátiť zmeny** funguje v gite, kým ich nekomitneš a kým sa súbory odvtedy nezmenili. Súbory, ktoré git ignoruje, sa nezálohujú.
- **História:** tlačidlo **+** začne nový chat a starý ostane uložený. Nájdeš ho pod hodinami vľavo hore, kde ho môžeš aj zmazať.
- **Každý chat patrí k jednému projektu.** Keď projekt zmeníš, začne sa nový chat.
- **Upozornenia:** keď agent skončí alebo čaká na teba a DUO nemáš pred sebou, macOS ťa upozorní.
- **Spotreba:** pri každej odpovedi vidíš, koľko tokenov stála.
- **Súbory a zmeny:** tlačidlo vpravo hore otvorí strom projektu a nekomitnuté zmeny z gitu. Strom a zmeny sú iba na čítanie.
- **Terminál:** ikona `>_` vedľa cesty ho otvorí v priečinku projektu.
- **Screenshot** vložíš do správy cez `Cmd+V`.
- **Jazyk a vzhľad:** slovenčina alebo angličtina, svetlý alebo tmavý režim.
- **Lokálne:** DUO beží na tvojom počítači a chaty ukladá do priečinka `data/`. Správy agentom idú cez ich služby (Anthropic, OpenAI).
- **Platby:** používa sa tvoje predplatné. `ANTHROPIC_API_KEY` sa do `claude` neposiela.

## Pre vývojárov

`npm run test:ui` a `npm run shots` potrebujú Node.js 22 alebo novší a Google Chrome.

| Príkaz | Čo robí |
|---|---|
| `npm test` | testy servera |
| `npm run test:ui` | testy rozhrania v Chrome |
| `npm run shots` | nové snímky do `docs/` |

| Premenná | Význam |
|---|---|
| `DUO_PORT` | port (predvolene `4545`) |
| `DUO_HOME` | priečinok s dátami (predvolene `data/`) |
| `DUO_NO_OPEN` | neotvárať prehliadač |
| `DUO_IDLE_MS` | po akom tichu agenta upozorniť (predvolene 10 minút) |
| `DUO_TEST_MS` | časový limit testov projektu (predvolene 10 minút) |
| `CHROME` | cesta ku Chrome pre testy a snímky |

- `server.js` – server, spúšťanie agentov, riadenie postupu
- `public/index.html` – rozhranie
- `macos/` – zdrojový kód appky pre macOS
- `test/` – testy s náhradnými CLI, nemíňajú limity predplatného

Písmo [Geist](https://vercel.com/font) je pod licenciou SIL OFL 1.1.
