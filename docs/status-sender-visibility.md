# Baileys status send vs. sender “My Status” visibility

## Finding

**The cause is unknown from the available primary-source evidence.** Baileys 7.1.1 supports relaying a status to `status@broadcast` and using `statusJidList` to include audience participants when resolving devices for encryption. Its source separately handles incoming status stanzas. Neither the pinned API/source nor the cited evidence specifies that a successful send is echoed into the sender's own Updates/My Status feed, or explains what additional server-side condition makes that happen.

This fits the observed report in this repository: the recipient saw the status, while the sender did not. Recipient visibility establishes that the content reached at least that recipient; it does not, by itself, establish sender-feed synchronization.

## Evidence (Baileys v7.1.1)

- `packages/baileys/src/Socket/messages-send.ts` identifies `status@broadcast` as a status target (lines 734–749); when it is a status and `statusJidList` exists, it appends that list to the participants used for device lookup (937–942). The `sendMessage` option is passed through to the relay (1901). This documents target/audience handling, **not** sender-feed insertion or visibility.
- `packages/baileys/src/Types/Message.ts` declares `statusJidList?: string[]` with the comment “jid list of participants for status@broadcast” (342–343; also 355–356). It makes no promise about sender-side display.
- `packages/baileys/src/Socket/messages-recv.ts` routes incoming `CB:status` stanzas to the ordinary message handler (2286–2291). This establishes an inbound status-processing path; it does not establish that outbound statuses are delivered back to the sender through it.
- The project's `docs/milestones.md` records the user-reported recipient visibility and absence from the sender's My Status view (lines 988–996); it explicitly leaves sender-side synchronization unresolved.

## Image/video status support assessment

The pinned API/source has a shared relay path for media and statuses: `AnyMediaMessageContent` includes `image` and `video` uploads; `messages-send.ts` derives `mediaType` from the message, enters the shared group/status relay branch, adds `statusJidList` when the destination is `status@broadcast`, and `sendMessage` passes that list to the relay. Static source evidence supports preparing image/video statuses with an explicit audience, but does **not** establish WhatsApp server acceptance for every image/video format, duration, or size. Separately approved live tests in this project were recipient-visible for one signature-checked JPEG and one H.264 MP4; see `docs/milestones.md`.

The project restricts image status inputs to signature-checked JPEG/PNG and video to signature-checked MP4, at no more than 10 MiB, but does not currently decode video to verify codec, duration, or playback suitability. In the separately approved live tests recorded in `docs/milestones.md`, the recipient confirmed seeing the specific 343-byte JPEG and 1-second H.264 MP4 from this test account. This validates those sample payloads only; it does not establish broad format, size, or duration compatibility.

## Hypotheses and limits

It is plausible that relay acceptance, delivery to the explicit audience, and synchronization into the sender's Updates UI are distinct behaviors. The cited Baileys code does not confirm this as WhatsApp's protocol contract, however. Possible causes such as server echo/sync behavior, client UI refresh, audience/account state, or a Baileys implementation gap are **hypotheses only**. No one is selected as the explanation.

This source-only investigation performed no live WhatsApp calls. No authoritative official WhatsApp documentation or Baileys first-party issue/discussion explaining this sender-visibility symptom was located. Therefore the precise cause and any supported remedy remain **unknown**.

## Primary-source references

- Baileys `v7.1.1` source, [`messages-send.ts`](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Socket/messages-send.ts#L734-L749), [audience device resolution](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Socket/messages-send.ts#L937-L942), [send option relay](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Socket/messages-send.ts#L1895-L1903).
- Baileys `v7.1.1` [`Message.ts` types](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Types/Message.ts#L141-L168) define image/video media content; [`MiscMessageGenerationOptions`](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Types/Message.ts#L338-L356) declares `statusJidList`.
- Baileys `v7.1.1` [`messages-recv.ts`](https://github.com/WhiskeySockets/Baileys/blob/v7.1.1/packages/baileys/src/Socket/messages-recv.ts#L2286-L2291).
