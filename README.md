# InVettura

Trasporto pubblico di Roma in tempo reale: tempi di attesa alle fermate, linee con schema e partenze, mezzi sulla mappa, ricerca per numero di vettura e calcolo del percorso con bus, tram, metro, treni regionali e Cotral.

App online: https://invettura.fili979.workers.dev/

Progetto personale, non commerciale e non affiliato ad ATAC, Roma TPL, Cotral o Trenitalia. Le previsioni possono differire dal servizio reale.

## Fonti dei dati

- **Roma Servizi per la Mobilità**: open data GTFS e GTFS-Realtime (ATAC e Roma TPL): fermate, linee, posizioni e previsioni.
- **[Transitous](https://transitous.org/)**: calcolo dei percorsi (motore [MOTIS](https://github.com/motis-project/motis)), con i dati aperti di ATAC, Roma TPL, Cotral, Trenitalia e altri. Elenco completo delle fonti: https://transitous.org/sources/
- **OpenStreetMap**: mappe © OpenStreetMap contributors.

## Come è fatto

| Cartella / file | Contenuto |
|---|---|
| `app/` | L'app che si apre nel browser: `index.html`, `app.js`, service worker, manifest e icone |
| `worker/worker.js` | Il "ponte" Cloudflare Worker: serve l'app, passa i feed in tempo reale, registra lo storico di 48 ore (corse perse) e inoltra a Transitous le richieste di percorso e di ricerca luoghi |
| `build.mjs` | Inserisce i file di `app/` dentro il Worker e scrive `dist/worker.js` |
| `dist/worker.js` | Il Worker completo, pronto da pubblicare |
| `wrangler.toml` | Configurazione per Cloudflare: nome, cron ogni 3 minuti, database D1 |

Dopo una modifica in `app/` o `worker/`, rigenera il file completo con:

```
node build.mjs
```

## Pubblicazione automatica da GitHub

Una volta collegato il repository, ogni modifica pubblicata su `main` va online da sola.

1. `wrangler.toml` contiene già il database D1 dello storico (`invettura-storico`), il cron e la data di compatibilità del Worker.
2. Nel pannello Cloudflare apri il Worker **invettura** → Settings → Build → collega questo repository, ramo `main`.
3. Lascia vuoto il comando di build: la ricomposizione la fa `wrangler.toml` (`node build.mjs`); il comando di pubblicazione è `npx wrangler deploy`.

Attenzione: con la pubblicazione automatica, cron e database vengono presi da `wrangler.toml`, non più dalle impostazioni del pannello.

Stato: pubblicazione automatica attiva dal 6 dicembre 2026 (Worker `invettura`, ramo `main`).

## Pubblicazione a mano (alternativa)

Copia tutto `dist/worker.js` nell'editor del Worker su Cloudflare e premi Deploy.

## Regole d'uso di Transitous

Il ponte rispetta le [regole d'uso dell'API](https://transitous.org/api/): ogni richiesta si identifica con nome dell'app e indirizzo, il link alle fonti è visibile nell'app e i calcoli di percorso sono limitati a 600 al giorno (contati nel database D1).

## Licenza

Codice rilasciato con licenza MIT (vedi `LICENSE`). I dati restano dei rispettivi titolari e seguono le loro licenze.
