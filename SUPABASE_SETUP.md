# Povezivanje zakazivanja, email-a i Google Calendar-a

Zahtevi preko sajta dobijaju status `pending` i privremeno blokiraju vreme. Salon
ih potvrđuje ili odbija preko bezbednog linka iz emaila. Potvrđeni termini se
dodaju u Google Calendar; otkazivanja ih uklanjaju.
Ponuda datuma je od danas do 21 dan unapred; ponedeljkom je salon zatvoren.

## Jednokratno podešavanje

1. Koristiti već napravljeni Supabase projekat salona.
2. U Supabase SQL Editor-u pokrenuti `supabase/schema.sql`, zatim `supabase/seed.sql`.
   Za email potvrdu/odbijanje, korisničko otkazivanje i sinhronizaciju događaja,
   pokrenuti i `supabase/migrations/20261203190000_booking_email_actions.sql`.
3. U Google Cloud Console-u napraviti projekat, uključiti **Google Calendar API**,
   napraviti service account i preuzeti JSON ključ. Ne stavljati taj ključ u sajt,
   git ili javni folder.
4. U Google Calendar-u salona otvoriti **Settings and sharing** za kalendar,
   podeliti ga sa `client_email` vrednošću iz service account JSON-a i dati mu
   pristup za izmene događaja (**Make changes to events**). Kopirati Calendar ID sa stranice
   **Integrate calendar**.
5. Verifikovati domen pošiljaoca u Resend-u, pa uneti sledeće u
   [Edge Function Secrets](https://supabase.com/dashboard/project/mangezutzmzedwfzylci/functions/secrets):
   - `SALON_NOTIFICATION_EMAIL` — adresa salona koja prima zahteve.
   - `RESEND_API_KEY` — API ključ iz Resend-a.
   - `RESEND_FROM` — verifikovana adresa, npr. `Guapa Beauty Concept <zakazivanje@vas-domen.rs>`.
   - `GOOGLE_CALENDAR_ID` — ID kalendara salona.
   - `GOOGLE_SERVICE_ACCOUNT_JSON` — kompletan JSON service account ključa.
   - `SITE_URL` — javni korenski URL objavljenog sajta, npr. `https://vas-domen.rs` (bez završne putanje).

   Unesi vrednosti direktno u Dashboard Secrets, ne kroz chat, sajt ili terminalsku
   komandu. `SUPABASE_URL` i `SUPABASE_SERVICE_ROLE_KEY` Supabase obezbeđuje funkcijama.
6. Instalirati Supabase CLI prema [zvaničnom uputstvu](https://supabase.com/docs/guides/local-development/cli/getting-started), zatim iz
   korena projekta pokrenuti prijavu i povezivanje:

   ```sh
   supabase login
   supabase link --project-ref mangezutzmzedwfzylci
   ```

   Ako CLI zatraži lozinku baze, unesi je direktno u terminal i nemoj je slati
   kroz chat.

7. Objaviti sve tri Edge Functions iz korena projekta:

   ```sh
   supabase functions deploy available-slots
   supabase functions deploy create-booking
   supabase functions deploy booking-actions
   ```

8. `booking-config.js` je već popunjen Project URL-om i javnim publishable key-em.
   `bookingEnabled` ostavi na `false` dok sve tri funkcije ne budu objavljene i probni
   zahtev uspešno ne prođe; tada ga promeni na `true`. Javni ključ je namenjen sajtu;
   service-role ključ nikad ne stavljati u ovaj fajl.
9. Objaviti sajt i napraviti probni zahtev. Proveriti da se zauzeti termini iz
   Google Calendar-a ne nude; salon dobija linkove za potvrdu/odbijanje, a klijent
   dobija link za otkazivanje. Potvrda dodaje događaj u Google Calendar. Otkazivanje
   uklanja samo taj događaj, oslobađa termin i obaveštava drugu stranu.

## Potvrda zahteva

- Novi zahtev dobija status `pending` i privremeno blokira vreme.
- Salon otvara link iz emaila, pa na stranici potvrđuje ili odbija zahtev. Potvrda
  dodaje događaj u Google Calendar; odbijanje oslobađa termin. Klijent dobija email
  sa ishodom zahteva.
- Klijent može da otkaže do tri sata pre početka preko bezbednog linka iz emaila.
- Salon može da otkaže do početka termina preko svog email linka; klijent dobija
  email obaveštenje o otkazivanju.
- Otkazivanje uklanja isključivo događaj koji je napravio sistem za tu rezervaciju;
  salon dobija obaveštenje da je termin ponovo slobodan.

Posetioci ne mogu čitati tabelu rezervacija. Funkcije čuvaju zahteve i vraćaju
samo slobodne satnice, uz proveru Google Calendar-a. Tokeni za email akcije se u
bazi čuvaju kao SHA-256 heševi. Lista se automatski osvežava svakih 30 sekundi dok
je korisnik na izboru termina.
