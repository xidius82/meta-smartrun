# SmartRun — Prototipo (Meta Ray-Ban Display)

Prototipo minimale (HTML/CSS/JS vanilla, zero dipendenze a pagamento) per verificare su **Meta Ray-Ban Display** (`600×600`, sfondo `#000000` puro = trasparente):

1. **Continuità GPS in standby**: se `watchPosition` continua a registrare quando il display va in standby e se la **Screen Wake Lock API** (`WL: ON / OFF / N/A`) è supportata.
2. **Condivisione WhatsApp**: se il pulsante `Condividi su WhatsApp` (`https://wa.me/?text=...`) apre WhatsApp con il riepilogo precompilato. Sono presenti anche due fallback pronti da testare: **Web Share** e **Copia testo**.

## Requisiti inclusi nel prototipo
- **HUD minimale**: km, tempo attivo e passo medio (`/km`).
- **Pausa / Riprendi (stesso pulsante)**: in pausa ferma tempo e GPS; alla ripresa azzera l'ultimo punto valido per non sommare spostamenti fatti da fermo/in pausa.
- **Filtri GPS anti-rumore**: scarta fix con accuratezza `> 35 m`, salti con velocità `> 10 m/s` (~36 km/h) e micro-jitter `< 2 m`.
- **Salvataggio continuo**: persistenza automatica in `localStorage` (`smartrun_proto_v1`) ad ogni fix e ogni secondo.
- **Conferma Stop**: doppio passaggio (`Stop` → `Annulla` / `Conferma Stop`) contro tocchi accidentali.
- **Segnale assente / buchi GPS**: banner esplicito se mancano fix validi per `> 10s` e contatore `Gap max` / `Standby` visibile sia durante la corsa sia nel riepilogo.

## Checklist test sugli occhiali
1. Pubblica la cartella via HTTPS (es. GitHub Pages) o tunnel HTTPS locale: `geolocation`, `wakeLock` e `serviceWorker` richiedono HTTPS.
2. Apri sugli occhiali, premi **Avvia** e controlla il badge `WL:`:
   - `WL: ON`: Wake Lock attiva.
   - `WL: N/A` o `WL: ERR`: Wake Lock non supportata o bloccata dalla WebView.
3. Lascia andare il display in standby per ~30–60 secondi camminando/muovendoti, poi riattiva lo schermo e guarda la riga diagnostica:
   - Se `Fix` è cresciuto e `Gap max` è basso, `watchPosition` continua in standby.
   - Se `Gap max` coincide con la durata dello standby, il browser sospende il GPS in standby.
4. Premi **Stop** → **Conferma Stop**.
5. Prova **Condividi su WhatsApp** (`wa.me`). Se non si apre, prova **Web Share** e **Copia testo**.
