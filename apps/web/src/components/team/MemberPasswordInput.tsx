import { T, useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function MemberPasswordInput({
  value,
  onChange,
  disabled = false,
  id = "team-member-password",
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
  readonly id?: string;
}) {
  const gt = useGT();
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block text-xs font-medium">
        <T>Member password</T>
      </label>
      <div className="flex gap-2">
        <Input
          id={id}
          type={visible ? "text" : "password"}
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={256}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          disabled={disabled}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          aria-label={visible ? gt("Hide password") : gt("Show password")}
          onClick={() => setVisible(!visible)}
        >
          {visible ? <T>Hide</T> : <T>Show</T>}
        </Button>
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
            // Rejection sampling avoids modulo bias for this readable alphabet.
            let password = "";
            while (password.length < 20) {
              for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
                if (byte < 256 - (256 % alphabet.length))
                  password += alphabet[byte % alphabet.length];
                if (password.length === 20) break;
              }
            }
            onChange(password);
            setVisible(true);
          }}
        >
          <T>Generate password</T>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || !value}
          onClick={() => void navigator.clipboard.writeText(value)}
        >
          <T>Copy password</T>
        </Button>
      </div>
    </div>
  );
}
