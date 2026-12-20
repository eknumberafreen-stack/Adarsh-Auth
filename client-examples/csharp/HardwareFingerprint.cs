using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace ImguiApp.Authentication
{
    /// <summary>
    /// Fast, NativeAOT-safe, zero-WMI physical hardware fingerprint.
    /// Reads SMBIOS motherboard/UUID, physical drive serial, CPU signature, and permanent NIC MAC.
    /// Computed once and cached in memory (&lt;2ms at startup, zero ongoing CPU/FPS cost).
    /// Survives Windows reset, clean reinstall, user account change, and VPN/IP change.
    /// </summary>
    public static class HardwareFingerprint
    {
        public sealed class Snapshot
        {
            public required string DeviceId { get; init; }
            public required string[] Signals { get; init; }
            public required string SignalsCsv { get; init; }
        }

        private static readonly Lazy<Snapshot> Cached = new(ComputeInternal, isThreadSafe: true);

        public static Snapshot Current => Cached.Value;
        public static string DeviceId => Cached.Value.DeviceId;
        public static string[] Signals => Cached.Value.Signals;
        public static string SignalsCsv => Cached.Value.SignalsCsv;

        private const uint RsmbSignature = 0x52534D42; // 'RSMB'
        private const uint IoctlStorageQueryProperty = 0x002D1400;
        private const uint FileShareReadWrite = 0x00000003;
        private const uint OpenExisting = 3;
        private static readonly IntPtr InvalidHandleValue = new(-1);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint GetSystemFirmwareTable(uint firmwareTableProviderSignature, uint firmwareTableID, byte[]? pFirmwareTableBuffer, uint bufferSize);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            IntPtr lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DeviceIoControl(
            IntPtr hDevice,
            uint dwIoControlCode,
            byte[] lpInBuffer,
            int nInBufferSize,
            byte[] lpOutBuffer,
            int nOutBufferSize,
            out int lpBytesReturned,
            IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static Snapshot ComputeInternal()
        {
            var anchors = new List<string>(4);

            string? mbRaw = TryReadSmbiosAnchor();
            if (!string.IsNullOrEmpty(mbRaw))
                anchors.Add("mb:" + Sha256Hex("mb|" + mbRaw));

            string? diskRaw = TryReadPhysicalDiskSerial();
            if (!string.IsNullOrEmpty(diskRaw))
                anchors.Add("disk:" + Sha256Hex("disk|" + diskRaw));

            string? cpuRaw = TryReadCpuSignature();
            if (!string.IsNullOrEmpty(cpuRaw))
                anchors.Add("cpu:" + Sha256Hex("cpu|" + cpuRaw));

            string? macRaw = TryReadPermanentMac();
            if (!string.IsNullOrEmpty(macRaw))
                anchors.Add("mac:" + Sha256Hex("mac|" + macRaw));

            string deviceId = anchors.Count > 0
                ? Sha256Hex("adarsh_dev_v1|" + string.Join("|", anchors))
                : Sha256Hex("adarsh_dev_fallback|" + Environment.MachineName + "|" + Environment.ProcessorCount);

            string[] arr = anchors.ToArray();
            return new Snapshot
            {
                DeviceId = deviceId,
                Signals = arr,
                SignalsCsv = string.Join(",", arr)
            };
        }

        private static string? TryReadSmbiosAnchor()
        {
            try
            {
                uint size = GetSystemFirmwareTable(RsmbSignature, 0, null, 0);
                if (size < 16 || size > 1024 * 1024)
                    return null;

                byte[] buf = new byte[size];
                uint read = GetSystemFirmwareTable(RsmbSignature, 0, buf, size);
                if (read < 16 || read > size)
                    return null;

                // RawSMBIOSData header is 8 bytes: Used20CallingMethod, Major, Minor, DmiRevision, Length (uint32)
                int tableLen = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf.AsSpan(4, 4));
                int offset = 8;
                int end = Math.Min(buf.Length, offset + tableLen);

                string? uuidHex = null;
                string? boardSerial = null;
                string? boardProduct = null;

                while (offset + 4 <= end)
                {
                    byte type = buf[offset];
                    byte len = buf[offset + 1];
                    if (len < 4 || offset + len > end)
                        break;

                    // Parse trailing double-null-terminated ASCII string list for this table
                    int strStart = offset + len;
                    var strings = new List<string>(8);
                    int p = strStart;
                    while (p < end)
                    {
                        if (buf[p] == 0)
                        {
                            if (p == strStart)
                            {
                                p += 2;
                                break;
                            }
                            p++;
                            break;
                        }
                        int z = p;
                        while (z < end && buf[z] != 0) z++;
                        strings.Add(Encoding.ASCII.GetString(buf, p, z - p).Trim());
                        p = z + 1;
                    }

                    if (type == 1 && len >= 24)
                    {
                        ReadOnlySpan<byte> uuid = buf.AsSpan(offset + 8, 16);
                        bool allZero = true;
                        bool allFf = true;
                        for (int i = 0; i < 16; i++)
                        {
                            if (uuid[i] != 0x00) allZero = false;
                            if (uuid[i] != 0xFF) allFf = false;
                        }
                        if (!allZero && !allFf)
                            uuidHex = Convert.ToHexString(uuid).ToLowerInvariant();
                    }
                    else if (type == 2 && len >= 8)
                    {
                        int prodIdx = buf[offset + 5];
                        int serIdx = buf[offset + 7];
                        if (prodIdx >= 1 && prodIdx <= strings.Count)
                        {
                            string candidate = CleanToken(strings[prodIdx - 1]);
                            if (IsUsableHardwareValue(candidate))
                                boardProduct = candidate;
                        }
                        if (serIdx >= 1 && serIdx <= strings.Count)
                        {
                            string candidate = CleanToken(strings[serIdx - 1]);
                            if (IsUsableHardwareValue(candidate))
                                boardSerial = candidate;
                        }
                    }
                    else if (type == 127)
                    {
                        break;
                    }

                    offset = p;
                }

                var parts = new List<string>(3);
                if (!string.IsNullOrEmpty(uuidHex)) parts.Add("u=" + uuidHex);
                if (!string.IsNullOrEmpty(boardSerial)) parts.Add("s=" + boardSerial);
                if (parts.Count == 0 && !string.IsNullOrEmpty(boardProduct)) parts.Add("p=" + boardProduct);
                return parts.Count > 0 ? string.Join(";", parts) : null;
            }
            catch
            {
                return null;
            }
        }

        private static string? TryReadPhysicalDiskSerial()
        {
            for (int drive = 0; drive < 3; drive++)
            {
                IntPtr handle = InvalidHandleValue;
                try
                {
                    // dwDesiredAccess = 0 requires NO admin privileges and still allows STORAGE_PROPERTY_QUERY.
                    handle = CreateFileW(
                        $@"\\.\PhysicalDrive{drive}",
                        0,
                        FileShareReadWrite,
                        IntPtr.Zero,
                        OpenExisting,
                        0,
                        IntPtr.Zero);

                    if (handle == InvalidHandleValue || handle == IntPtr.Zero)
                        continue;

                    // STORAGE_PROPERTY_QUERY { PropertyId = StorageDeviceProperty (0), QueryType = PropertyStandardQuery (0), AdditionalParameters[1] }
                    byte[] query = new byte[12];
                    byte[] outBuf = new byte[1024];
                    if (!DeviceIoControl(handle, IoctlStorageQueryProperty, query, query.Length, outBuf, outBuf.Length, out int returned, IntPtr.Zero) || returned < 28)
                        continue;

                    // STORAGE_DEVICE_DESCRIPTOR.SerialNumberOffset is at byte offset 24 (uint32)
                    uint serialOffset = BinaryPrimitives.ReadUInt32LittleEndian(outBuf.AsSpan(24, 4));
                    if (serialOffset > 0 && serialOffset < returned)
                    {
                        int end = (int)serialOffset;
                        while (end < returned && outBuf[end] != 0) end++;
                        string serial = CleanToken(Encoding.ASCII.GetString(outBuf, (int)serialOffset, end - (int)serialOffset));
                        if (IsUsableHardwareValue(serial))
                            return serial;
                    }
                }
                catch
                {
                    // Try next drive
                }
                finally
                {
                    if (handle != InvalidHandleValue && handle != IntPtr.Zero)
                        CloseHandle(handle);
                }
            }
            return null;
        }

        private static string? TryReadCpuSignature()
        {
            try
            {
                if (!OperatingSystem.IsWindows())
                    return null;

                using RegistryKey? key = Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0");
                if (key == null) return null;

                string vendor = CleanToken(key.GetValue("VendorIdentifier") as string);
                string ident = CleanToken(key.GetValue("Identifier") as string);
                string name = CleanToken(key.GetValue("ProcessorNameString") as string);
                string combined = $"{vendor}|{ident}|{name}|{Environment.ProcessorCount}";
                return IsUsableHardwareValue(name) || IsUsableHardwareValue(ident) ? combined : null;
            }
            catch
            {
                return null;
            }
        }

        private static string? TryReadPermanentMac()
        {
            try
            {
                string? best = null;
                foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.NetworkInterfaceType is NetworkInterfaceType.Loopback
                        or NetworkInterfaceType.Tunnel
                        or NetworkInterfaceType.Unknown)
                        continue;

                    string desc = (nic.Description + " " + nic.Name).ToLowerInvariant();
                    if (desc.Contains("virtual") || desc.Contains("vmware") || desc.Contains("hyper-v")
                        || desc.Contains("vbox") || desc.Contains("tap-") || desc.Contains("tun")
                        || desc.Contains("wintun") || desc.Contains("wireguard") || desc.Contains("openvpn")
                        || desc.Contains("nordlynx") || desc.Contains("radmin") || desc.Contains("hamachi")
                        || desc.Contains("zerotier") || desc.Contains("tailscale") || desc.Contains("bluetooth"))
                        continue;

                    byte[] bytes = nic.GetPhysicalAddress().GetAddressBytes();
                    if (bytes.Length != 6) continue;
                    bool allZero = true;
                    for (int i = 0; i < 6; i++)
                        if (bytes[i] != 0) allZero = false;
                    if (allZero) continue;

                    // Ignore locally administered (randomized/spoofed) MAC bit (0x02 in first octet)
                    if ((bytes[0] & 0x02) != 0) continue;

                    string mac = Convert.ToHexString(bytes).ToLowerInvariant();
                    if (best == null || string.CompareOrdinal(mac, best) < 0)
                        best = mac;
                }
                return best;
            }
            catch
            {
                return null;
            }
        }

        private static string CleanToken(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
            var sb = new StringBuilder(raw.Length);
            foreach (char c in raw.Trim())
            {
                if (c >= 33 && c <= 126) sb.Append(char.ToLowerInvariant(c));
                else if (c == ' ' && sb.Length > 0 && sb[^1] != ' ') sb.Append(' ');
            }
            return sb.ToString().Trim();
        }

        private static bool IsUsableHardwareValue(string val)
        {
            if (string.IsNullOrWhiteSpace(val) || val.Length < 4) return false;
            string compact = val.Replace("-", "").Replace("_", "").Replace(" ", "").Replace(".", "");
            if (compact.Length < 4) return false;

            // Filter known junk OEM placeholder strings
            if (compact is "0000" or "000000" or "00000000" or "defaultstring" or "tobefilledbyoem"
                or "systemserialnumber" or "baseboardserialnumber" or "none" or "unknown" or "na"
                or "notapplicable" or "notspecified" or "123456789" or "0123456789" or "chassisserialnumber")
                return false;

            bool allSame = true;
            for (int i = 1; i < compact.Length; i++)
            {
                if (compact[i] != compact[0]) { allSame = false; break; }
            }
            return !allSame;
        }

        private static string Sha256Hex(string input)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(input);
            Span<byte> digest = stackalloc byte[32];
            SHA256.HashData(bytes, digest);
            return Convert.ToHexString(digest).ToLowerInvariant();
        }
    }
}
