"use client";

import { clinicalProviderPlaceLabels } from "@/src/lib/clinical-records/client-contracts";
import { ChevronRightIcon, XIcon } from "lucide-react";
import { useId, type RefCallback } from "react";

import {
  LINK_PAGE_LINK_CLASS,
  LINK_PAGE_NIGHT_TOKENS,
  LinkPageError,
  LinkPageLink,
  LinkPageScreen,
} from "@/src/components/link-page/link-page-shell";
import { Avatar, AvatarFallback, AvatarImage } from "@/src/components/ui/avatar";
import { Button } from "@/src/components/ui/button";
import { Input } from "@/src/components/ui/input";
import { Skeleton } from "@/src/components/ui/skeleton";
import providerLogos from "@/src/lib/clinical-records/provider-logos.json";
import { Spinner } from "@/src/components/ui/spinner";
import type {
  ClinicalDoctorSearchResultContract,
  ClinicalProviderSearchResultContract,
} from "@/src/lib/clinical-records/client-contracts";
import { cn } from "@/src/lib/utils";
import { DoctorResultList, WebLookupLoadingCard } from "./doctor-search-views";

const PROVIDER_ROW_CLASS = "rounded-[18px] bg-[#2A2622] px-4 py-3.5";

export interface ProviderSearchViewProps {
  query: string;
  providers: readonly ClinicalProviderSearchResultContract[];
  doctors?: readonly ClinicalDoctorSearchResultContract[];
  hasSearched: boolean;
  searchPending: boolean;
  webLookupPending?: boolean;
  canSearchOnline?: boolean;
  webLookupMessage?: string | null;
  searchError: string | null;
  startError: string | null;
  startingProviderId: string | null;
  selectedProviderId: string | null;
  inputRef?: RefCallback<HTMLInputElement>;
  onQueryChange: (value: string, composing?: boolean) => void;
  onSearch: () => void;
  onSearchOnline?: () => void;
  onUseLocation: () => void;
  onSelect: (provider: ClinicalProviderSearchResultContract) => void;
  onSelectDoctor?: (doctor: ClinicalDoctorSearchResultContract) => void;
  onRestart: () => void;
}

export function ProviderSearchView({ inputRef, ...props }: ProviderSearchViewProps) {
  const id = useId();
  const inputId = `${id}-search`;
  const resultsId = `${id}-results`;
  const statusId = `${id}-status`;
  const doctors = props.doctors ?? [];
  const locked = Boolean(props.startingProviderId || props.selectedProviderId);
  const totalMatches = props.providers.length + doctors.length;
  const noMatches = props.hasSearched && !props.searchPending && !props.webLookupPending && !props.searchError && totalMatches === 0;
  const atRest = !props.searchPending && !props.webLookupPending && !props.searchError && !props.hasSearched;

  return (
    <LinkPageScreen
      announceDetail={false}
      below={
        <div className="flex flex-col pt-[18px]" style={LINK_PAGE_NIGHT_TOKENS}>
          <form
            role="search"
            method="post"
            onSubmit={(event) => { event.preventDefault(); props.onSearch(); }}
          >
            <label htmlFor={inputId} className="sr-only">Doctor, hospital, or clinic</label>
            <div className="relative">
              <Input
                id={inputId}
                name="provider-search"
                autoComplete="off"
                defaultValue={props.query}
                inputSize="lg"
                maxLength={120}
                required
                placeholder="Doctor, hospital, city, or ZIP"
                className="h-14 rounded-[18px] border-0 bg-[#2A2622] pr-12 pl-[18px] text-[17px] font-medium text-[#FFFCF6] placeholder:text-[#FFFCF6]/50"
                aria-controls={resultsId}
                aria-describedby={statusId}
                ref={inputRef}
                readOnly={locked}
                onInput={(event) => props.onQueryChange(event.currentTarget.value, "isComposing" in event.nativeEvent && Boolean(event.nativeEvent.isComposing))}
                onCompositionEnd={(event) => props.onQueryChange(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown") return;
                  const first = event.currentTarget.closest("section")?.querySelector<HTMLButtonElement>("ul button:not(:disabled)");
                  if (first) { event.preventDefault(); first.focus(); }
                }}
              />
              {props.query && !locked ? (
                <Button
                  type="button"
                  variant="unstyled"
                  size="unstyled"
                  aria-label="Clear hospital search"
                  className="absolute top-1/2 right-1.5 flex size-11 -translate-y-1/2 items-center justify-center text-[#FFFCF6]/60"
                  onClick={(event) => {
                    const input = event.currentTarget.closest("form")?.querySelector<HTMLInputElement>("input");
                    if (input) { input.value = ""; input.focus(); }
                    props.onQueryChange("");
                  }}
                >
                  <XIcon aria-hidden="true" className="size-5" />
                </Button>
              ) : null}
            </div>
            <button className="sr-only" disabled={locked || props.searchPending} type="submit">
              Search
            </button>
          </form>
          {!props.query && !locked ? (
            <Button type="button" variant="ghost" disabled={props.searchPending} onClick={props.onUseLocation}>
              Use my location
            </Button>
          ) : null}

          {props.startError ? (
            <div className="flex flex-col items-center pt-3">
              <LinkPageError>{props.startError}</LinkPageError>
              <a
                className={LINK_PAGE_LINK_CLASS}
                href="/records/connect?launch=clinical-records"
                onClick={props.onRestart}
              >
                Start a new connection
              </a>
            </div>
          ) : null}

          <ProviderSearchResults
            atRest={atRest}
            doctors={doctors}
            noMatches={noMatches}
            resultsId={resultsId}
            statusId={statusId}
            totalMatches={totalMatches}
            view={props}
          />
        </div>
      }
      detail={props.hasSearched
        ? undefined
        : "You’ll sign in on your provider’s website and choose what to share with Murph."}
      title="Find your doctor or hospital."
    />
  );
}

function searchStatusLabel(
  props: Omit<ProviderSearchViewProps, "inputRef">,
  noMatches: boolean,
  totalMatches: number,
): string {
  if (noMatches) return "No matching providers";
  if (props.webLookupPending) return "Searching online";
  if (props.searchPending) return "Finding your care provider";
  if (props.searchError) return "Search unavailable";
  if (props.hasSearched) return `${totalMatches} ${totalMatches === 1 ? "match" : "matches"}`;
  return "Start typing to see matching providers";
}

function ProviderSearchResults({ atRest, doctors, noMatches, resultsId, statusId, totalMatches, view: props }: {
  atRest: boolean;
  doctors: readonly ClinicalDoctorSearchResultContract[];
  noMatches: boolean;
  resultsId: string;
  statusId: string;
  totalMatches: number;
  view: Omit<ProviderSearchViewProps, "inputRef">;
}) {
  const rowDisabled = props.searchPending || Boolean(props.webLookupPending) || Boolean(props.startingProviderId);
  return (
    <>
      <p
        id={statusId}
        aria-live="polite"
        className={atRest || noMatches
          ? "sr-only"
          : "px-0.5 pt-[18px] pb-2.5 text-sm font-semibold leading-5 tabular-nums text-[#FFFCF6]/60"}
      >
        {searchStatusLabel(props, noMatches, totalMatches)}
      </p>
      {props.searchError ? (
        <div className="flex flex-col items-center">
          <LinkPageError>{props.searchError}</LinkPageError>
          {props.query && <LinkPageLink onClick={props.onSearch}>Try again</LinkPageLink>}
        </div>
      ) : null}
      {props.onSelectDoctor ? (
        <DoctorResultList
          doctors={doctors}
          disabled={rowDisabled || Boolean(props.selectedProviderId)}
          onSelectDoctor={props.onSelectDoctor}
        />
      ) : null}
      {props.providers.length > 0 && doctors.length > 0 ? (
        <p className="px-0.5 pb-2 text-sm font-semibold leading-5 text-[#FFFCF6]/60">
          Hospitals &amp; clinics
        </p>
      ) : null}
      <ul
        id={resultsId}
        aria-label="Matching hospitals and clinics"
        aria-busy={props.searchPending}
        className="flex flex-col gap-2"
      >
        {props.providers.map((provider) => (
          <ProviderResult
            key={provider.id}
            provider={provider}
            pending={props.startingProviderId === provider.id}
            disabled={rowDisabled || Boolean(props.selectedProviderId && props.selectedProviderId !== provider.id)}
            onSelect={() => props.onSelect(provider)}
          />
        ))}
      </ul>
      {props.searchPending && totalMatches === 0 ? (
        <div aria-hidden="true" className="flex flex-col gap-2">
          {[0, 1, 2].map((index) => (
            <Skeleton className="h-[72px] rounded-[18px]" key={index} />
          ))}
        </div>
      ) : null}
      {props.webLookupPending ? <WebLookupLoadingCard /> : null}
      {props.webLookupMessage ? (
        <p className="pt-3 text-sm font-medium leading-[20px] text-[#FFFCF6]/60">
          {props.webLookupMessage}
        </p>
      ) : null}
      {props.canSearchOnline && props.onSearchOnline && !props.webLookupPending ? (
        <div className="pt-4">
          <button
            type="button"
            disabled={rowDisabled}
            onClick={props.onSearchOnline}
            className="inline-flex h-11 items-center rounded-full bg-[#FFFCF6]/12 px-4 text-sm font-semibold text-[#FFFCF6] transition-colors hover:bg-[#FFFCF6]/18 disabled:opacity-50"
          >
            Search online for &ldquo;{props.query.trim()}&rdquo;
          </button>
        </div>
      ) : null}
      {noMatches ? (
        <p className="pt-[18px] text-base font-medium leading-[22px] text-[#FFFCF6]/60">
          Try another name, city, or ZIP code. Your portal may not be supported yet.
        </p>
      ) : null}
    </>
  );
}

function ProviderResult({ provider, disabled, pending, onSelect }: {
  provider: ClinicalProviderSearchResultContract;
  disabled: boolean;
  pending: boolean;
  onSelect: () => void;
}) {
  const descriptionId = useId();
  const logos: Readonly<Record<string, string>> = providerLogos;
  const labels = clinicalProviderPlaceLabels(provider);
  return (
    <li>
      <button
        type="button"
        aria-label={`Continue to ${provider.brandName} patient portal`}
        aria-describedby={descriptionId}
        aria-busy={pending}
        disabled={disabled}
        onClick={onSelect}
        className={cn(
          PROVIDER_ROW_CLASS,
          "flex w-full items-center gap-3 text-left outline-offset-2 transition-opacity focus-visible:outline-2 focus-visible:outline-[#FFFCF6]/70 disabled:pointer-events-none disabled:opacity-50",
        )}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const buttons = [...(event.currentTarget.closest("ul")?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
          const index = buttons.indexOf(event.currentTarget);
          const next = buttons[index + (event.key === "ArrowDown" ? 1 : -1)];
          event.preventDefault();
          if (next) next.focus();
          else if (event.key === "ArrowUp") event.currentTarget.closest("section")?.querySelector<HTMLInputElement>("input")?.focus();
        }}
      >
        <Avatar className="h-11 w-16 shrink-0 items-center justify-center rounded-[10px] bg-[#FFFCF6] after:rounded-[10px]">
          <AvatarImage src={logos[provider.id]} alt="" loading="lazy" className="aspect-auto rounded-none object-contain p-1" />
          <AvatarFallback className="rounded-[10px] bg-[#FFFCF6] text-xs font-semibold text-[#2D3436]">
            {provider.brandName.split(/\s+/).slice(0, 2).map((word) => word[0]).join("")}
          </AvatarFallback>
        </Avatar>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-pretty text-[17px] font-semibold leading-[22px]">{provider.brandName}</span>
          <span id={descriptionId} className="flex flex-col gap-0.5 text-sm font-medium leading-[19px] text-[#FFFCF6]/60">
            {labels.length ? labels.map((label, index) => <span key={index}>{label}</span>) : "Patient portal"}
          </span>
        </span>
        {pending ? (
          <span className="flex shrink-0 items-center gap-2 text-sm font-medium text-[#FFFCF6]/60">
            <Spinner />
            <span className="sr-only sm:not-sr-only">Opening portal</span>
          </span>
        ) : (
          <ChevronRightIcon aria-hidden="true" className="size-5 shrink-0 text-[#FFFCF6]/40" />
        )}
      </button>
    </li>
  );
}
