import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { randomAvatarSeed } from "../shared/avatar";
import { remoteAvatarImageUrl } from "../shared/avatar-image";
import type { BotAvatar } from "../shared/bot";
import { Button, Field, Row, Text, type Colors } from "./ui";
import { canPickAvatarImage, pickAvatarImage } from "./web";

type Picture = Pick<BotAvatar, "seed" | "imageUrl">;

export function AvatarPictureFields({
  colors,
  value,
  onChange,
  labels,
  onUploadBusyChange,
  onValidationChange,
}: {
  colors: Colors;
  value: Picture;
  onChange(patch: Partial<Picture>): void;
  labels: Record<"seed" | "imageUrl" | "regenerate" | "upload" | "uploading" | "remove" | "invalidImageUrl" | "uploadError", string>;
  onUploadBusyChange?(busy: boolean): void;
  onValidationChange?(invalid: boolean): void;
}) {
  const [draft, setDraft] = useState<{ source: string | null; text: string; invalid: boolean } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState(false);
  const cancelUpload = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelUpload.current?.(), []);

  const imageUrl = value.imageUrl;
  const uploaded = imageUrl?.startsWith("data:");
  const activeDraft = !uploaded && draft?.source === imageUrl ? draft : null;
  const urlText = activeDraft?.text ?? imageUrl ?? "";
  const invalidUrl = activeDraft?.invalid ?? false;
  useEffect(() => {
    if (!invalidUrl) return;
    onValidationChange?.(true);
    return () => onValidationChange?.(false);
  }, [invalidUrl, onValidationChange]);

  const changePicture = (patch: Partial<Picture>) => {
    setDraft(null);
    setUploadError(false);
    onChange(patch);
  };

  const upload = async () => {
    if (cancelUpload.current) return;
    const controller = new AbortController();
    cancelUpload.current = () => {
      controller.abort();
      onUploadBusyChange?.(false);
    };
    setUploading(true);
    onUploadBusyChange?.(true);
    setUploadError(false);
    try {
      const picture = await pickAvatarImage(controller.signal);
      if (picture && !controller.signal.aborted) changePicture({ imageUrl: picture });
    } catch {
      if (!controller.signal.aborted) setUploadError(true);
    } finally {
      if (!controller.signal.aborted) {
        cancelUpload.current = null;
        setUploading(false);
        onUploadBusyChange?.(false);
      }
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <Field label={labels.seed} value={value.seed} onChangeText={(seed) => onChange({ seed })}
        colors={colors} autoCapitalize="none" />
      {!uploaded ? (
        <Field label={labels.imageUrl} value={urlText} colors={colors} autoCapitalize="none" placeholder="https://…"
          onChangeText={(text) => {
            const source = remoteAvatarImageUrl(text);
            const invalid = !source && !!text.trim();
            setDraft({ source: invalid ? imageUrl : source, text, invalid });
            setUploadError(false);
            if (!invalid && source !== imageUrl) onChange({ imageUrl: source });
          }} />
      ) : null}
      <Row>
        <Button label={labels.regenerate} colors={colors} compact tone="secondary" disabled={uploading}
          onPress={() => changePicture({ seed: randomAvatarSeed(), imageUrl: null })} />
        {canPickAvatarImage ? (
          <Button label={uploading ? labels.uploading : labels.upload} colors={colors} compact tone="secondary" disabled={uploading}
            onPress={() => void upload()} />
        ) : null}
        {imageUrl ? (
          <Button label={labels.remove} colors={colors} compact tone="secondary" disabled={uploading}
            onPress={() => changePicture({ imageUrl: null })} />
        ) : null}
      </Row>
      {uploadError || invalidUrl ? (
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{uploadError ? labels.uploadError : labels.invalidImageUrl}</Text>
      ) : null}
    </View>
  );
}
