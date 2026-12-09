import { Database } from "bun:sqlite";
import { MessageSearch } from "../src/modules/search/messages";
import { MetadataSearch } from "../src/modules/search/metadata";
import { WhatsAppRepository } from "../src/storage/repository";

// Synthetic in-memory data only. Never reads the user's account or database.
const db = new Database(":memory:");
try {
  const repo = new WhatsAppRepository(db, "synthetic-benchmark");
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      repo.saveChat({
        id: `${i}@s.whatsapp.net`,
        name: i % 10 === 0 ? "searchable project fixture" : "ordinary fixture",
      });
    }
    for (let i = 0; i < 5000; i++) {
      repo.saveMessage(
        {
          key: { remoteJid: "123@s.whatsapp.net", id: String(i).padStart(6, "0"), fromMe: false },
          messageTimestamp: 1_700_000_000 + i,
          message:
            i % 2 === 0
              ? {
                  documentMessage: {
                    fileName: i % 10 === 0 ? "searchable-marker.pdf" : "ordinary.pdf",
                  },
                }
              : {
                  conversation:
                    i % 10 === 1 ? "searchable marker fixture" : "ordinary fixture message",
                },
        },
        "history",
      );
    }
  })();
  const messages = new MessageSearch(repo);
  const metadata = new MetadataSearch(repo);
  function measure(fn: () => void) {
    for (let i = 0; i < 5; i++) fn();
    const samples: number[] = [];
    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      fn();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return { p50Ms: Number(samples[24]?.toFixed(3)), p95Ms: Number(samples[47]?.toFixed(3)) };
  }
  console.log(
    JSON.stringify(
      {
        backend: "in-memory synthetic",
        chatRecords: 1000,
        messageRecords: 5000,
        textMatches: 500,
        attachmentMatches: 500,
        conversationMatches: 100,
        warmups: 5,
        runs: 50,
        pageSize: 20,
        messages: measure(() => {
          messages.search({ query: "searchable", limit: 20 });
        }),
        attachments: measure(() => {
          metadata.attachments({ query: "searchable", limit: 20 });
        }),
        conversations: measure(() => {
          metadata.conversations({ query: "searchable", limit: 20 });
        }),
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
