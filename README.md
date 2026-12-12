# SoapMaster Mobile

- **Phone app:** https://patbad.github.io/sm/app/ (open in Chrome on Android, then "Install app")
- **Clinic computer pickup page:** https://patbad.github.io/sm (type the code shown in the phone app)

The phone drafts SOAP and procedure notes with your own Claude and OpenAI keys (stored only on the phone), using the same prompts as the SoapMaster desktop extension. "Send to computer" encrypts the note (AES-256-GCM, key derived from the pairing code) and passes it through the ntfy.sh relay, which only sees ciphertext and drops it after about 12 hours. The pickup page decrypts it in the browser and shows per-section Copy buttons. Nothing is stored on the clinic computer.
