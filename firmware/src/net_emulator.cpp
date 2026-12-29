// The network card of Espressif's QEMU (OpenCores Ethernet), for automatic tests only. Not part of the real firmware.
#ifdef GAMMA_NO_RADIO
#include "net.h"
#include <Network.h>
#include <esp_heap_caps.h>
#include <esp_mac.h>
#include <lwip/dns.h>
#include <lwip/etharp.h>
#include <lwip/netif.h>
#include <lwip/pbuf.h>
#include <lwip/tcpip.h>
#include <netif/ethernet.h>

namespace net {
static constexpr uint32_t BASE = 0x600CD000, DESC = BASE + 0x400;
static constexpr int RX = 8, SIZE = 1600;                 // descriptor 0 sends, 1..RX receive
static inline volatile uint32_t& reg(uint32_t a) { return *(volatile uint32_t*)a; }
static struct netif card;
static uint8_t* buffers;
static bool up = false;

static uint8_t* buffer(int i) { return buffers + i * SIZE; }
static void setDesc(int i, uint32_t flags, uint32_t len) {
  reg(DESC + i * 8 + 4) = (uint32_t)buffer(i);
  reg(DESC + i * 8) = flags | (len << 16);                // written last: this hands it to the card
}

static err_t output(struct netif*, struct pbuf* p) {
  if (p->tot_len > SIZE) return ERR_IF;
  pbuf_copy_partial(p, buffer(0), p->tot_len, 0);
  setDesc(0, 0xE000 | 0x1800, p->tot_len);                // ready, interrupt flag, wrap, pad, crc
  return ERR_OK;
}

static void receive(void*) {
  for (int i = 1;; ) {
    uint32_t d = reg(DESC + i * 8);
    if (d & 0x8000) { vTaskDelay(1); continue; }          // still empty
    uint32_t len = d >> 16;
    struct pbuf* p = pbuf_alloc(PBUF_RAW, len, PBUF_RAM);
    if (p) { pbuf_take(p, buffer(i), len); if (card.input(p, &card) != ERR_OK) pbuf_free(p); }
    setDesc(i, 0xC000 | (i == RX ? 0x2000 : 0), 0);
    i = i == RX ? 1 : i + 1;
  }
}

static err_t init(struct netif* n) {
  n->name[0] = 'q'; n->name[1] = 'e';
  n->mtu = 1500; n->hwaddr_len = 6;
  esp_read_mac(n->hwaddr, ESP_MAC_ETH);
  n->flags = NETIF_FLAG_BROADCAST | NETIF_FLAG_ETHARP | NETIF_FLAG_ETHERNET;
  n->output = etharp_output;
  n->linkoutput = output;
  return ERR_OK;
}

void begin() {
  Network.begin();
  buffers = (uint8_t*)heap_caps_calloc(RX + 1, SIZE, MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
  reg(BASE) = 0xA000 | 0x800; reg(BASE) = 0xA000;         // reset
  reg(BASE + 0x20) = 1;                                   // one descriptor for sending
  for (int i = 1; i <= RX; i++) setDesc(i, 0xC000 | (i == RX ? 0x2000 : 0), 0);
  reg(BASE + 0x18) = (64 << 16) | SIZE;
  reg(BASE) = 0xA000 | 0x23;                              // send, receive, accept every address
  tcpip_callback([](void*) {                              // QEMU's built-in network, fixed addresses
    ip4_addr_t ip, mask, gw; ip_addr_t dns;
    IP4_ADDR(&ip, 10, 0, 2, 15); IP4_ADDR(&mask, 255, 255, 255, 0); IP4_ADDR(&gw, 10, 0, 2, 2); IP_ADDR4(&dns, 10, 0, 2, 3);
    netif_add(&card, &ip, &mask, &gw, nullptr, init, tcpip_input);
    netif_set_default(&card); netif_set_link_up(&card); netif_set_up(&card);
    dns_setserver(0, &dns);
    up = true;
  }, nullptr);
  xTaskCreate(receive, "card", 4096, nullptr, 5, nullptr);
}
bool connected() { return up; }
}
#endif
