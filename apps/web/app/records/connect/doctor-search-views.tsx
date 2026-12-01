"use client";

import { ArrowLeftIcon, CheckIcon, ChevronRightIcon, PlusIcon } from "lucide-react";

import {
  LINK_PAGE_LINK_CLASS,
  LinkPageError,
  LinkPageScreen,
} from "@/src/components/link-page/link-page-shell";
import { Avatar, AvatarFallback, AvatarImage } from "@/src/components/ui/avatar";
import { Skeleton } from "@/src/components/ui/skeleton";
import { Spinner } from "@/src/components/ui/spinner";
import type {
  ClinicalDoctorPortalContract,
  ClinicalDoctorSearchResultContract,
} from "@/src/lib/clinical-records/client-contracts";
import providerLogos from "@/src/lib/clinical-records/provider-logos.json";
import { cn } from "@/src/lib/utils";

const CARD_CLASS = "rounded-[18px] bg-[#2A2622]";

export function doctorInitials(name: string): string {
  const words = name
    .replace(/^dr\.?\s+/iu, "")
    .replace(/,\s*(?:md|do|np|pa|pa-c|aprn|dpm|dds|dmd|phd|psyd)\.?$/iu, "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  return words.slice(0, 2).map((word) => word[0]?.toUpperCase() ?? "").join("") || "DR";
}

export function doctorSubtitle(doctor: ClinicalDoctorSearchResultContract): string {
  const locality = [doctor.city, doctor.state].filter(Boolean).join(", ");
  const distance = doctor.approximateDistanceMiles === null
    ? null
    : doctor.approximateDistanceMiles < 1
      ? "less than 1 mi"
      : `about ${doctor.approximateDistanceMiles} mi`;
  return [doctor.primarySpecialty, locality, distance].filter(Boolean).join(" · ");
}

export function doctorHeading(doctor: ClinicalDoctorSearchResultContract): string {
  if (!doctor.credentials) return doctor.displayName;
  const lower = doctor.displayName.toLowerCase();
  if (lower.includes(doctor.credentials.toLowerCase())) return doctor.displayName;
  return `${doctor.displayName}, ${doctor.credentials}`;
}

export function officeLabel(doctor: ClinicalDoctorSearchResultContract): string {
  return doctor.practiceName || `${doctor.displayName}'s office`;
}

function PortalTile({ portal }: { portal: Pick<ClinicalDoctorPortalContract, "id" | "logoPath" | "name"> }) {
  const logos: Readonly<Record<string, string>> = providerLogos;
  const src = portal.logoPath ?? logos[portal.id];
  return (
    <Avatar className="size-8 shrink-0 items-center justify-center rounded-[8px] bg-[#FFFCF6] after:rounded-[8px]">
      {src ? <AvatarImage src={src} alt="" loading="lazy" className="aspect-auto rounded-none object-contain p-1" /> : null}
      <AvatarFallback className="rounded-[8px] bg-[#FFFCF6] text-xs font-semibold text-[#191714]">
        {portal.name.trim()[0]?.toUpperCase() ?? "H"}
      </AvatarFallback>
    </Avatar>
  );
}

export function DoctorResultList({
  doctors,
  disabled,
  onSelectDoctor,
}: {
  doctors: readonly ClinicalDoctorSearchResultContract[];
  disabled: boolean;
  onSelectDoctor: (doctor: ClinicalDoctorSearchResultContract) => void;
}) {
  if (doctors.length === 0) return null;
  const hasWebOnly = doctors.every((doctor) => doctor.source === "web_lookup");
  return (
    <div className="flex flex-col gap-2.5 pb-4">
      <div className="flex items-center justify-between px-0.5">
        <span className="text-sm font-semibold leading-5 text-[#FFFCF6]/60">
          {doctors.length === 1 ? "Doctor" : `Doctors · ${doctors.length}`}
        </span>
        {hasWebOnly ? (
          <span className="rounded-full bg-[#F5B041]/15 px-2.5 py-0.5 text-xs font-semibold text-[#F5B041]">
            Found online
          </span>
        ) : null}
      </div>
      <ul aria-label="Matching doctors" className={cn(CARD_CLASS, "divide-y divide-[#FFFCF6]/10 overflow-hidden")}>
        {doctors.map((doctor) => (
          <DoctorResultRow
            key={doctor.id}
            doctor={doctor}
            disabled={disabled}
            onSelect={() => onSelectDoctor(doctor)}
          />
        ))}
      </ul>
    </div>
  );
}

function DoctorResultRow({
  doctor,
  disabled,
  onSelect,
}: {
  doctor: ClinicalDoctorSearchResultContract;
  disabled: boolean;
  onSelect: () => void;
}) {
  const primaryPortal = doctor.portals[0] ?? null;
  const subtitle = doctorSubtitle(doctor);
  const heading = doctorHeading(doctor);
  const isWeb = doctor.source === "web_lookup";

  return (
    <li>
      <button
        type="button"
        disabled={disabled}
        onClick={onSelect}
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left outline-offset-[-2px] transition-opacity focus-visible:outline-2 focus-visible:outline-[#FFFCF6]/70 disabled:pointer-events-none disabled:opacity-50"
      >
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#FFFCF6]/10 text-sm font-semibold text-[#FFFCF6]"
        >
          {doctorInitials(doctor.displayName)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-pretty text-[17px] font-semibold leading-[22px] text-[#FFFCF6]">
              {heading}
            </span>
            {isWeb ? (
              <span className="rounded-full bg-[#F5B041]/15 px-2 py-0.5 text-[11px] font-semibold text-[#F5B041]">
                Found online
              </span>
            ) : null}
          </span>
          {subtitle ? (
            <span className="text-sm font-medium leading-[19px] text-[#FFFCF6]/60">
              {subtitle}
            </span>
          ) : null}
          {primaryPortal ? (
            <span className="inline-flex w-fit items-center gap-2 rounded-full bg-[#191714]/70 py-1 pr-3 pl-1.5 text-xs font-medium text-[#FFFCF6]/85">
              <PortalTile portal={primaryPortal} />
              <span>
                {isWeb ? "Likely connects via " : "Connects via "}
                <strong className="font-semibold text-[#FFFCF6]">{primaryPortal.name}</strong>
              </span>
            </span>
          ) : (
            <span className="text-xs font-medium text-[#FFFCF6]/55">
              {officeLabel(doctor)} · {doctor.officeRequestedAt ? "Requested" : "Not connected to Murph"}
            </span>
          )}
        </span>
        <ChevronRightIcon aria-hidden="true" className="size-5 shrink-0 text-[#FFFCF6]/40" />
      </button>
    </li>
  );
}

export function WebLookupLoadingCard() {
  return (
    <div
      aria-busy="true"
      role="status"
      className="flex flex-col gap-3 pt-4"
    >
      <div className="flex items-center gap-2 px-0.5 text-sm font-semibold text-[#FFFCF6]/75">
        <Spinner />
        <span>Searching online…</span>
      </div>
      <div aria-hidden="true" className={cn(CARD_CLASS, "flex flex-col gap-3 p-4")}>
        <div className="flex items-center gap-3">
          <Skeleton className="size-10 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-5 w-44 rounded-md" />
            <Skeleton className="h-4 w-56 rounded-md" />
          </div>
        </div>
        <Skeleton className="h-9 w-60 rounded-full" />
      </div>
    </div>
  );
}

export function ConfirmDoctorPortalView({
  doctor,
  selectedPortalId,
  lockedPortalId,
  pending,
  startError,
  onSelectPortal,
  onContinue,
  onBack,
  onSearchClinicName,
  onRestart,
}: {
  doctor: ClinicalDoctorSearchResultContract;
  selectedPortalId: string;
  lockedPortalId?: string | null;
  pending: boolean;
  startError: string | null;
  onSelectPortal: (portalId: string) => void;
  onContinue: (portal: ClinicalDoctorPortalContract) => void;
  onBack: () => void;
  onSearchClinicName: () => void;
  onRestart?: () => void;
}) {
  const activePortal = doctor.portals.find((portal) => portal.id === selectedPortalId) ?? doctor.portals[0]!;
  const isWeb = doctor.source === "web_lookup";
  const subtitle = doctorSubtitle(doctor);
  const portalLocked = Boolean(lockedPortalId && lockedPortalId !== activePortal.id);

  return (
    <LinkPageScreen
      announceDetail={false}
      below={
        <div className="flex flex-col pt-4">
          <button
            type="button"
            disabled={pending}
            onClick={onBack}
            className="mb-5 inline-flex w-fit items-center gap-1.5 text-sm font-medium text-[#FFFCF6]/70 hover:text-[#FFFCF6] disabled:opacity-50"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
            <span>Back to results</span>
          </button>

          <div className="mb-5 flex items-center gap-3.5">
            <span
              aria-hidden="true"
              className="flex size-12 shrink-0 items-center justify-center rounded-full bg-[#FFFCF6]/12 text-base font-semibold text-[#FFFCF6]"
            >
              {doctorInitials(doctor.displayName)}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-xl font-semibold text-[#FFFCF6]">{doctorHeading(doctor)}</span>
              {subtitle ? <span className="text-sm font-medium text-[#FFFCF6]/65">{subtitle}</span> : null}
            </div>
          </div>

          <div className={cn(CARD_CLASS, "flex flex-col gap-3 p-4")}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold tracking-wide text-[#FFFCF6]/55 uppercase">
                Records connect through
              </span>
              {isWeb ? (
                <span className="rounded-full bg-[#F5B041]/15 px-2.5 py-0.5 text-xs font-semibold text-[#F5B041]">
                  Found online
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-2">
              {doctor.portals.map((portal) => {
                const selected = portal.id === activePortal.id;
                const disabled = pending || Boolean(lockedPortalId && lockedPortalId !== portal.id);
                return (
                  <button
                    key={portal.id}
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => onSelectPortal(portal.id)}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-[14px] p-2.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-50",
                      selected ? "bg-[#FFFCF6]/10 ring-1 ring-[#FFFCF6]/35" : "bg-[#191714]/50 hover:bg-[#FFFCF6]/5",
                    )}
                  >
                    <PortalTile portal={portal} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-[16px] font-semibold text-[#FFFCF6]">{portal.name}</span>
                      {portal.place ? (
                        <span className="text-sm font-medium text-[#FFFCF6]/60">{portal.place}</span>
                      ) : null}
                      {portal.possiblyIncludedThrough ? (
                        <span className="text-xs font-medium text-[#FFFCF6]/55">
                          May already be included through {portal.possiblyIncludedThrough}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <p className="pt-4 text-base font-medium leading-[22px] text-[#FFFCF6]/75">
            Next, you&apos;ll sign in on their portal.
          </p>

          {isWeb ? (
            <p className="pt-2 text-sm font-medium text-[#F5B041]">
              Make sure this is your portal
            </p>
          ) : null}

          {startError ? (
            <div className="flex flex-col items-center pt-3">
              <LinkPageError>{startError}</LinkPageError>
              <a
                className={LINK_PAGE_LINK_CLASS}
                href="/records/connect?launch=clinical-records"
                onClick={onRestart}
              >
                Start a new connection
              </a>
            </div>
          ) : null}

          <button
            type="button"
            disabled={pending || portalLocked}
            aria-busy={pending}
            onClick={() => onContinue(activePortal)}
            className="mt-6 flex h-[60px] w-full items-center justify-center gap-2 rounded-[18px] bg-[#FFFCF6] text-[19px] font-semibold text-[#191714] transition-opacity hover:opacity-95 disabled:pointer-events-none disabled:opacity-60"
          >
            {pending ? (
              <>
                <Spinner />
                <span>Opening portal</span>
              </>
            ) : (
              "Continue"
            )}
          </button>

          <div className="mt-7 flex flex-col items-center">
            <button
              type="button"
              disabled={pending || Boolean(lockedPortalId)}
              onClick={onSearchClinicName}
              className="text-[17px] font-medium text-[#FFFCF6]/90 underline underline-offset-4 hover:text-[#FFFCF6] disabled:opacity-50"
            >
              Search clinic name
            </button>
          </div>
        </div>
      }
      title={doctor.displayName}
    />
  );
}

export function UnsupportedDoctorOfficeView({
  doctor,
  requestPending,
  requestError,
  onRequestOffice,
  onBack,
  onSearchHospital,
}: {
  doctor: ClinicalDoctorSearchResultContract;
  requestPending: boolean;
  requestError: string | null;
  onRequestOffice: (doctor: ClinicalDoctorSearchResultContract) => void;
  onBack: () => void;
  onSearchHospital: () => void;
}) {
  const requested = Boolean(doctor.officeRequestedAt);
  const practice = officeLabel(doctor);
  const subtitle = doctorSubtitle(doctor);

  return (
    <LinkPageScreen
      announceDetail={false}
      below={
        <div className="flex flex-col pt-4">
          <button
            type="button"
            disabled={requestPending}
            onClick={onBack}
            className="mb-5 inline-flex w-fit items-center gap-1.5 text-sm font-medium text-[#FFFCF6]/70 hover:text-[#FFFCF6] disabled:opacity-50"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
            <span>Back to results</span>
          </button>

          <div className={cn(CARD_CLASS, "divide-y divide-[#FFFCF6]/10 overflow-hidden")}>
            <div className="flex items-center gap-3 p-4">
              <span
                aria-hidden="true"
                className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#FFFCF6]/10 text-sm font-semibold text-[#FFFCF6]"
              >
                {doctorInitials(doctor.displayName)}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[17px] font-semibold text-[#FFFCF6]">{doctorHeading(doctor)}</span>
                {subtitle ? <span className="text-sm font-medium text-[#FFFCF6]/60">{subtitle}</span> : null}
              </span>
            </div>
            <div className="flex items-center gap-3 p-4">
              <span
                aria-hidden="true"
                className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-dashed border-[#FFFCF6]/25 text-xs font-semibold text-[#FFFCF6]/50"
              >
                {practice[0]?.toUpperCase() ?? "O"}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[16px] font-semibold text-[#FFFCF6]">{practice}</span>
                <span className={cn("text-sm font-medium", requested ? "text-[#7FD19E]" : "text-[#FFFCF6]/55")}>
                  {requested ? "Requested today" : "Not connected to Murph"}
                </span>
              </span>
            </div>
          </div>

          {requestError ? (
            <div className="pt-4">
              <LinkPageError>{requestError}</LinkPageError>
            </div>
          ) : null}

          <div className="mt-6 flex flex-col items-start gap-4">
            {requested ? (
              <button
                type="button"
                disabled
                aria-disabled="true"
                className="inline-flex h-12 items-center gap-2 rounded-full bg-[#7FD19E]/15 px-5 text-[16px] font-semibold text-[#7FD19E]"
              >
                <CheckIcon aria-hidden="true" className="size-4" />
                <span>Requested</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={requestPending}
                aria-busy={requestPending}
                onClick={() => onRequestOffice(doctor)}
                className="inline-flex h-12 items-center gap-2 rounded-full bg-[#FFFCF6] px-5 text-[16px] font-semibold text-[#191714] transition-opacity hover:opacity-95 disabled:pointer-events-none disabled:opacity-60"
              >
                {requestPending ? (
                  <>
                    <Spinner />
                    <span>Sending request</span>
                  </>
                ) : (
                  <>
                    <PlusIcon aria-hidden="true" className="size-4" />
                    <span>Request this office</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onSearchHospital}
              className={cn(LINK_PAGE_LINK_CLASS, "pt-1 text-left text-[16px]")}
            >
              Or try searching a hospital you&apos;ve visited
            </button>
          </div>
        </div>
      }
      title={
        requested
          ? `Got it. We'll work on connecting ${practice}.`
          : `Murph can't connect to ${practice} yet.`
      }
    />
  );
}
