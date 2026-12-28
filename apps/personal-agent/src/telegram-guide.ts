import type { Actions } from "./buttons.ts";

export function welcome(french: boolean) {
  return french
    ? [
        "🔥 Salut, je suis Lava. Parle-moi comme à un assistant, par écrit ou en vocal.",
        "« Il faut que je pense à appeler le dentiste demain à 9 h. »\n« Surveille ce prix chaque matin et préviens-moi sous 300 €. »\n« Résume ce PDF et relève les échéances. »",
        "Je peux mémoriser tes préférences. Les photos et PDF restent 30 jours dans ton espace privé. Je garde la transcription des vocaux, jamais l’enregistrement. L’historique reste jusqu’à effacement.",
        "Telegram ne chiffre pas ce chat de bout en bout. Garde tes mots de passe et ta carte hors du chat.",
      ].join("\n\n")
    : [
        "🔥 Hi, I’m Lava. Tell me what you need in a message or voice note.",
        "“I need to call the dentist tomorrow at nine.”\n“Watch this price every morning and let me know below €300.”\n“Summarize this PDF and flag deadlines.”",
        "I can remember preferences. Photos and PDFs stay in private storage for 30 days. I keep transcripts, never voice recordings. Chat history stays until erased.",
        "Telegram bot chats aren’t end-to-end encrypted. Keep passwords and payment details out of chat.",
      ].join("\n\n");
}

export function startActions(french: boolean): Actions {
  return [
    [
      { label: french ? "Mes rappels" : "Reminders", command: "/alarms" },
      { label: french ? "Mes suivis" : "Missions", command: "/missions" },
      { label: french ? "Aide" : "Help", command: "/help" },
    ],
  ];
}

export const guide = [
  "/goals · research and comparisons · /activity · recent actions\nAsk for a PDF, CSV or Excel file.",
  "Send a voice note up to 2 minutes, a location, a forwarded message, a photo or PDF up to 4 MiB.",
  "/files · /file ID question · /deletefile ID\nDeleting a file leaves extracted text in history.\n/voice on or /voice off · English and Spanish audio replies",
  "/memory · /alarms · /missions · /usage · /quiet 22-08\n/panel · settings and time zone\n/vault · /login · /card · encrypted vault\n/export · download history\n/erase · erase Lava data",
  "/browser open https://example.com\n/browser · take over to sign in or pay\n/browser resume · /browser close\n/browser screenshot · /browser tabs · /browser tab N\n/browser download N\n/browser upload N FILE_ID https://origin\n/browser remember https://origin\n/browser restore https://origin\n/browser forget",
  "Only save a session on a site you trust. Telegram retains messages separately.",
].join("\n\n");

export function quietRequest(text: string) {
  const request =
    /^(?:\/quiet |quiet hours (?:from )?|(?:mode silencieux|heures silencieuses) (?:de )?)([01]?\d|2[0-3])(?:h|:00)?\s*(?:-|to|à)\s*([01]?\d|2[0-3])(?:h|:00)?[.!]?$/iu.exec(
      text.trim(),
    );
  if (request && Number(request[1]) !== Number(request[2])) {
    return {
      start: String(Number(request[1])),
      end: String(Number(request[2])),
    };
  }
  if (
    /^(?:\/quiet off|turn off quiet hours|désactive le mode silencieux)[.!]?$/iu.test(
      text.trim(),
    )
  ) {
    return { start: "", end: "" };
  }
  return undefined;
}

export function previewButtons(review: string) {
  const match = /\n\/lava-confirm-day ([a-f0-9-]{36})$/u.exec(review);
  const french = review.includes("Je confirme");
  if (!match) {
    return undefined;
  }
  return {
    text: review.slice(0, match.index),
    actions: [
      [
        {
          label: french ? "Confirmer l’annulation" : "Confirm cancellation",
          command: "/lava-confirm-day " + match[1],
        },
        {
          label: french ? "Tout garder" : "Keep all",
          command: "/lava-keep-day " + match[1],
        },
      ],
    ],
  };
}
