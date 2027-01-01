"use client";

import * as React from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

const Select = SelectPrimitive.Root;

const SelectGroup = SelectPrimitive.Group;

const SelectValue = SelectPrimitive.Value;

// A disabled <fieldset> disables the trigger, but Radix only knows its own `disabled`
// prop and would still open. It skips events that are already prevented.
function keepClosedWhenDisabled(event: React.SyntheticEvent<HTMLButtonElement>) {
  if (event.currentTarget.matches(":disabled")) event.preventDefault();
}

const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, onPointerDown, onClick, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      "flex h-8 w-full items-center justify-between rounded-[2px] border border-input bg-transparent px-3 text-[13px] ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1",
      className,
    )}
    {...props}
    onPointerDown={(event) => {
      onPointerDown?.(event);
      keepClosedWhenDisabled(event);
    }}
    onClick={(event) => {
      onClick?.(event);
      keepClosedWhenDisabled(event);
    }}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-3.5 w-3.5 opacity-50" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 relative z-50 max-h-96 min-w-[8rem] overflow-hidden rounded-[2px] border border-border bg-popover text-popover-foreground shadow-[0_4px_12px_rgba(11,16,21,0.08)]",
        position === "popper" &&
          "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
        className,
      )}
      position={position}
      {...props}
    >
      <SelectPrimitive.Viewport
        className={cn(
          "p-1",
          position === "popper" &&
            "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]",
        )}
      >
        {children}
      </SelectPrimitive.Viewport>
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
));
SelectContent.displayName = SelectPrimitive.Content.displayName;

const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & { icon?: React.ReactNode }
>(({ className, children, icon, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    // Text starts at the left edge for every row (icon or not); the selection
    // check always sits in the same reserved slot on the right.
    className={cn(
      "relative flex h-8 w-full cursor-default select-none items-center rounded-[2px] pl-2 pr-8 text-[13px] outline-none focus:bg-muted focus:text-foreground data-[disabled]:pointer-events-none data-[state=checked]:bg-accent data-[state=checked]:text-foreground data-[disabled]:opacity-50 data-[state=checked]:focus:bg-accent",
      className,
    )}
    {...props}
  >
    {icon && <span className="mr-2 flex shrink-0 items-center">{icon}</span>}
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-3.5 w-3.5" />
      </SelectPrimitive.ItemIndicator>
    </span>
  </SelectPrimitive.Item>
));
SelectItem.displayName = SelectPrimitive.Item.displayName;

// Non-selectable placeholder row for an empty popover: plain muted text, no
// focus and no value, so it reads as "nothing here" rather than a choice.
const SelectEmpty = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, children, ...props }, ref) => (
    <div
      ref={ref}
      className={cn("px-2 py-1.5 text-[12px] text-muted-foreground", className)}
      {...props}
    >
      {children}
    </div>
  ),
);
SelectEmpty.displayName = "SelectEmpty";

export { Select, SelectGroup, SelectValue, SelectTrigger, SelectContent, SelectItem, SelectEmpty };
