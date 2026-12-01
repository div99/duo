# DUO

[English](README.md) | **Slovensky**

**Jeden chat pre Claude Code aj Codex.** Jeden agent navrhne riešenie, druhý ho posúdi a ty rozhodneš. Potom jeden zmeny urobí a druhý ich skontroluje.

![Diskusia a rozhodnutie](docs/sk-decision-desktop-light.png)

<p>
  <img src="docs/sk-question-desktop-dark.png" width="64%" alt="Tmavý režim – otázka od agenta">
  <img src="docs/sk-done-mobile-light.png" width="26%" alt="Zobrazenie na mobile">
</p>

## Spustenie

### Windows

Potrebuješ Node.js 18 alebo novší, Git a prihlásené CLI nástroje Claude Code (`claude`) a Codex (`codex login`). Podporované sú natívne spustiteľné súbory aj štandardné inštalácie cez npm.

Po stiahnutí projektu spusti dvojklikom `start.cmd` v Prieskumníkovi alebo príkazom `.\start.cmd` v PowerShelli. DUO sa otvorí na <http://127.0.0.1:4545>. Okno nechaj otvorené; server vypneš cez `Ctrl+C`.

Spúšťaj ho pod účtom, kde si prihlásený do oboch CLI; práva správcu netreba. Obmedzený sandbox môže blokovať spúšťanie agentov chybou `spawn EPERM`. Výber priečinka používa Windows PowerShell a tlačidlo terminálu otvorí PowerShell v priečinku projektu.

### macOS

Potrebuješ:

- macOS, Node.js 18 alebo novší a Git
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
3. **Implementuj, alebo daj posúdiť** – pod návrhom sú dve tlačidlá (ak sa agent pýta, odpovedz mu správou). **Implementovať** návrh rovno zrealizuje a kontrolu kódu si potom môžeš vyžiadať. **Dať posúdiť** ho pošle druhému agentovi a pokračuje sa takto. Ak agent zaujme stanovisko k otázke názoru alebo rozhodnutia, je pod ním len tlačidlo na posúdenie: agenti ho prediskutujú a výsledok sa zobrazí bez zmeny súborov.
4. **Rozhodni** – o sporných bodoch agenti najviac 3 kolá diskutujú. Ak sa nezhodnú, uvidíš stanovisko každého agenta aj s dôvodom a pri každom bode vyberieš ty alebo napíšeš vlastné riešenie; voľbu môžeš meniť, kým nevyberieš, kto to urobí.
5. **Vyber, kto to urobí** – druhý zmeny skontroluje. Chyby sa opravia a opravy sa ešte raz overia. Ak sa agent niečo opýta, DUO počká na tvoju odpoveď. Ak nezmení žiadny súbor, môžeš mu odpovedať a skúsi to znova.
6. **Komitni alebo vráť** – na konci si zmeny pozrieš a komitneš ich priamo z DUO (s pushom alebo bez neho), alebo ich vrátiš. Karta povie, či kód niekto skontroloval, a ukáže nálezy, ktoré ostali otvorené.

Čo napíšeš počas rozbehnutej úlohy, dostanú aj agenti v jej ďalších krokoch. Po **Hotovo** začnú agenti ďalšiu správu s čistou pamäťou, aby sa šetrili tokeny; na karte sa to dá vypnúť.

## Čo sa hodí vedieť

- **Právo meniť súbory dáva DUO iba tomu, kto úlohu robí,** a iba počas práce a opráv. Ak máš v nastaveniach Claude Code alebo v projekte vlastné povolenia, platia navyše.
- **Projekt maj v gite,** nech si zmeny vieš skontrolovať a vrátiť.
- **Zastaviť** sa dá kedykoľvek. Správa počas automatického kroku ho tiež zastaví. Zastavenú úlohu dokončíš tlačidlom **Pokračovať**, novú začneš cez **+**.
- **Tichý agent:** ak sa 10 minút neozve, vyberieš, či počkať, alebo ho zastaviť.
- **Vrátiť zmeny** funguje v gite, kým ich nekomitneš a kým sa súbory odvtedy nezmenili. Súbory, ktoré git ignoruje, sa nezálohujú.
- **História:** tlačidlo **+** začne nový chat a starý ostane uložený. Nájdeš ho pod hodinami vľavo hore, kde ho môžeš vyhľadať podľa textu správ aj zmazať.
- **Každý chat patrí k jednému projektu.** Keď projekt zmeníš, začne sa nový chat.
- **Upozornenia:** keď agent skončí alebo čaká na teba a DUO nemáš pred sebou, prehliadač ťa upozorní, ak si povolil upozornenia; macOS appka používa systémové upozornenia.
- **Model a spotreba:** pri každej odpovedi vidíš, ktorý model ju napísal a koľko tokenov stála.
- **Súbory a zmeny:** tlačidlo vpravo hore otvorí strom projektu a nekomitnuté zmeny z gitu. Iba na čítanie.
- **Terminál:** ikona `>_` vedľa cesty ho otvorí v priečinku projektu.
- **Screenshot** vložíš do správy cez `Ctrl+V` na Windowse alebo `Cmd+V` na macOS.
- **Jazyk a vzhľad:** slovenčina alebo angličtina, svetlý alebo tmavý režim.
- **Lokálne:** DUO beží na tvojom počítači a chaty ukladá do priečinka `data/`. Správy agentom idú cez ich služby (Anthropic, OpenAI).
- **Platby:** používa sa tvoje predplatné. `ANTHROPIC_API_KEY` sa do `claude` neposiela.

## Pre vývojárov

`npm run test:ui` a `npm run shots` potrebujú Node.js 22 alebo novší a Google Chrome.

| Príkaz | Čo robí |
|---|---|
| `npm test` | testy platforiem a servera s náhradnými CLI, bez spotreby predplatného |
| `npm run test:ui` | testy rozhrania v Chrome |
| `npm run shots` | nové snímky do `docs/` |

| Premenná | Význam |
|---|---|
| `DUO_PORT` | port (predvolene `4545`) |
| `DUO_HOME` | priečinok s dátami (predvolene `data/`) |
| `DUO_NO_OPEN` | neotvárať prehliadač |
| `DUO_IDLE_MS` | po akom tichu agenta upozorniť (predvolene 10 minút) |
| `CHROME` | cesta ku Chrome pre testy a snímky |

- `server.js` – server, spúšťanie agentov, riadenie postupu
- `public/index.html` – rozhranie
- `macos/` – zdrojový kód appky pre macOS
- `test/` – testy s náhradnými CLI, nemíňajú limity predplatného

Písmo [Geist](https://vercel.com/font) je pod licenciou SIL OFL 1.1.
