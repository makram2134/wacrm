import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-lg border border-[#E9EDEF] bg-white px-2.5 py-2 text-base text-[#111B21] transition-colors outline-none placeholder:text-[#667781] focus-visible:border-[#00A884] focus-visible:ring-3 focus-visible:ring-[#00A884]/30 disabled:cursor-not-allowed disabled:bg-[#F0F2F5] disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
